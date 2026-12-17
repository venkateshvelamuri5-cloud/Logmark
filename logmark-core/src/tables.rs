//! Exact answers over spreadsheet tables.
//!
//! Passage search only returns the rows that best match a question, so a
//! model asked "how many..." or "which..." sees part of the sheet and guesses.
//! This module reads the question (columns it names, cell values it mentions,
//! numeric comparisons, and whether it wants a count, list, average, maximum
//! or breakdown), runs it over every row, and writes the result as plain
//! facts for the model to put into words. Nothing here calls a model.

use std::collections::{BTreeMap, HashMap, HashSet};

use regex::Regex;
use serde::{Deserialize, Serialize};

/// One sheet (or CSV file) with its header row.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Table {
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

/// The facts computed for one table.
#[derive(Serialize, Debug, Clone)]
pub struct TableAnswer {
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    pub total_rows: usize,
    pub matched_rows: usize,
    pub text: String,
}

const MAX_LISTED: usize = 40;
const MAX_FULL_ROWS: usize = 5;

/// Words that carry no column/value meaning in a question.
const QUESTION_STOP: &[&str] = &[
    "a", "an", "the", "of", "in", "on", "at", "to", "for", "by", "from", "with", "without", "and", "or", "is", "are",
    "was", "were", "be", "been", "has", "have", "had", "do", "does", "did", "there", "that", "this", "these", "those",
    "it", "its", "their", "they", "them", "i", "we", "you", "me", "my", "our", "your", "what", "which", "who", "whom",
    "whose", "how", "many", "much", "list", "show", "give", "tell", "please", "all", "any", "every", "each", "per",
    "number", "count", "total", "average", "mean", "avg", "sum", "highest", "lowest", "maximum", "minimum", "max",
    "min", "most", "least", "largest", "smallest", "greatest", "top", "bottom", "more", "less", "fewer", "greater",
    "than", "above", "below", "over", "under", "least", "between", "equal", "exactly", "atleast", "about", "can",
    "could", "would", "should", "will", "into", "as", "not", "no", "yes", "if", "than", "also", "only", "just",
    "name", "names", "get", "got", "find", "whether", "so", "far", "currently", "currentl", "row", "rows", "entry",
    "entries", "record", "records", "breakdown", "distribution", "group", "grouped", "common", "value", "values",
    "data", "sheet", "file", "table", "spreadsheet", "excel", "csv", "document",
];

fn stem(t: &str) -> String {
    let n = t.chars().count();
    if !t.is_ascii() || t.chars().any(|c| c.is_ascii_digit()) {
        return t.to_string();
    }
    if n > 5 && t.ends_with("ing") {
        return t[..t.len() - 3].to_string();
    }
    if n > 4 && t.ends_with("ed") {
        return t[..t.len() - 2].to_string();
    }
    if n > 4 && t.ends_with("ies") {
        return format!("{}y", &t[..t.len() - 3]);
    }
    if n > 3 && t.ends_with('s') && !t.ends_with("ss") && !t.ends_with("us") && !t.ends_with("is") {
        return t[..t.len() - 1].to_string();
    }
    t.to_string()
}

/// Lowercase word tokens with their byte offset; "7.5" stays one token.
fn words(text: &str) -> Vec<(usize, String)> {
    let lower = text.to_lowercase();
    let mut out = Vec::new();
    let mut start = None;
    let chars: Vec<(usize, char)> = lower.char_indices().collect();
    for (i, &(pos, c)) in chars.iter().enumerate() {
        let decimal_point = c == '.'
            && start.is_some()
            && i > 0
            && chars[i - 1].1.is_ascii_digit()
            && chars.get(i + 1).map_or(false, |n| n.1.is_ascii_digit());
        if c.is_alphanumeric() || decimal_point {
            start.get_or_insert(pos);
        } else if let Some(s) = start.take() {
            out.push((s, lower[s..pos].to_string()));
        }
    }
    if let Some(s) = start {
        out.push((s, lower[s..].to_string()));
    }
    out
}

fn stems(text: &str) -> Vec<String> {
    words(text).into_iter().map(|(_, w)| stem(&w)).collect()
}

/// Leading number of a cell ("7 days" -> 7, "1,200" -> 1200).
fn number(cell: &str) -> Option<f64> {
    let t = cell.trim().replace(',', "");
    let end = t
        .char_indices()
        .take_while(|&(i, c)| c.is_ascii_digit() || (c == '.' && i > 0) || (c == '-' && i == 0))
        .map(|(i, c)| i + c.len_utf8())
        .last()?;
    t[..end].parse().ok()
}

/// Value used for numeric comparisons: the cell's number, or 0 for cells
/// like "Immediate" / "Nil" in an otherwise numeric column (notice periods).
fn compare_value(cell: &str) -> Option<f64> {
    number(cell).or_else(|| {
        let c = cell.trim().to_lowercase();
        matches!(c.as_str(), "immediate" | "immediately" | "immediate joiner" | "nil" | "none" | "zero" | "no notice").then_some(0.0)
    })
}

fn fmt_num(x: f64) -> String {
    if (x - x.round()).abs() < 1e-9 {
        format!("{}", x.round() as i64)
    } else {
        let s = format!("{:.2}", x);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Cmp {
    Gt,
    Ge,
    Lt,
    Le,
    Eq,
    Between(f64),
}

struct Column {
    header: String,
    header_stems: Vec<String>,
    numeric: bool,
    distinct: usize,
}

struct Profile {
    cols: Vec<Column>,
    label: Option<usize>,
}

fn profile(t: &Table) -> Profile {
    let cols: Vec<Column> = t
        .headers
        .iter()
        .enumerate()
        .map(|(i, h)| {
            let vals: Vec<&str> = t.rows.iter().filter_map(|r| r.get(i)).map(|v| v.trim()).filter(|v| !v.is_empty()).collect();
            let nums = vals.iter().filter(|v| compare_value(v).is_some()).count();
            let distinct = vals.iter().collect::<HashSet<_>>().len();
            Column {
                header: h.trim().to_string(),
                header_stems: stems(h).into_iter().filter(|s| s.len() >= 2).collect(),
                numeric: !vals.is_empty() && nums * 10 >= vals.len() * 6,
                distinct,
            }
        })
        .collect();
    // The column that names each row: a mostly-unique text column, preferring
    // headers like "name", "title" or "id".
    let rows = t.rows.len().max(1);
    let label = cols
        .iter()
        .enumerate()
        .filter(|(_, c)| !c.numeric && !c.header.is_empty() && c.distinct * 10 >= rows * 6)
        .max_by_key(|(i, c)| {
            let named = c.header_stems.iter().any(|s| matches!(s.as_str(), "name" | "title" | "id" | "employee" | "candidate"));
            (named as usize, c.distinct, usize::MAX - i)
        })
        .map(|(i, _)| i);
    Profile { cols, label }
}

fn cell<'a>(t: &'a Table, row: usize, col: usize) -> &'a str {
    t.rows[row].get(col).map(|s| s.trim()).unwrap_or("")
}

#[derive(Default)]
struct Intent {
    count: bool,
    list: bool,
    avg: bool,
    sum: bool,
    max: bool,
    min: bool,
    group: bool,
}

fn intent(q: &str) -> Intent {
    let has = |re: &str| Regex::new(re).unwrap().is_match(q);
    let count = has(r"\bhow many\b|\bnumber of\b|\bcount\b|\bhow much\b.*\b(rows|entries)\b");
    Intent {
        count,
        list: has(r"\b(list|which|who|whom|whose|show|names?|give me|display|identify)\b"),
        avg: has(r"\b(average|mean|avg)\b"),
        sum: !count && has(r"\b(sum|total)\b"),
        max: has(r"\b(highest|maximum|max|largest|greatest|biggest|most|top|longest|oldest|latest)\b"),
        min: has(r"\b(lowest|minimum|min|smallest|least|fewest|shortest|earliest|youngest)\b"),
        group: has(r"\b(per|each|by|breakdown|distribution|wise|split|grouped|group)\b"),
    }
}

/// Numeric comparisons in the question: (byte offset, comparison, value).
fn comparisons(q: &str) -> Vec<(usize, Cmp, f64, (usize, usize))> {
    let num = r"(-?\d+(?:\.\d+)?)(?:\s*(?:days?|weeks?|months?|years?|yrs?|lpa|lakhs?|lacs?|k|%|percent)\b)?";
    let pats: Vec<(String, Cmp)> = vec![
        (format!(r"\bbetween\s+{}\s+(?:and|to|-)\s+{}", num, num), Cmp::Between(0.0)),
        (format!(r"\bbudget\b[^\d.?]{{0,40}}?{}", num), Cmp::Le),
        (format!(r"{}\s*(?:\w+\s+){{0,2}}?budget\b", num), Cmp::Le),
        (format!(r"\bwithin\s*{}", num), Cmp::Le),
        (format!(r"(?:\bmore than|\bgreater than|\bhigher than|\babove|\bover|\bexceeding|\bexceeds|>)\s*{}", num), Cmp::Gt),
        (format!(r"(?:\bat least|\bminimum of|\bno less than|\bor more\b|>=)\s*{}", num), Cmp::Ge),
        (format!(r"(?:\bless than|\bfewer than|\blower than|\bbelow|\bunder|<)\s*{}", num), Cmp::Lt),
        (format!(r"(?:\bat most|\bmaximum of|\bno more than|\bup to|<=)\s*{}", num), Cmp::Le),
        (format!(r"(?:\bequal to|\bexactly|\bequals|=)\s*{}", num), Cmp::Eq),
        (format!(r"{}\s*(?:\w+\s+)?(?:or more|or above|and above|plus|\+)", num), Cmp::Ge),
        (format!(r"{}\s*(?:\w+\s+)?(?:or less|or below|and below)", num), Cmp::Le),
    ];
    let mut out: Vec<(usize, Cmp, f64, (usize, usize))> = Vec::new();
    for (p, kind) in pats {
        for c in Regex::new(&p).unwrap().captures_iter(q) {
            let m = c.get(0).unwrap();
            if out.iter().any(|(_, _, _, (s, e))| m.start() < *e && *s < m.end()) {
                continue;
            }
            let a: f64 = c[1].parse().unwrap_or(0.0);
            let cmp = match kind {
                Cmp::Between(_) => {
                    let b: f64 = c[2].parse().unwrap_or(a);
                    out.push((m.start(), Cmp::Between(a.max(b)), a.min(b), (m.start(), m.end())));
                    continue;
                }
                k => k,
            };
            out.push((m.start(), cmp, a, (m.start(), m.end())));
        }
    }
    out
}

fn passes(cmp: Cmp, x: f64, v: f64) -> bool {
    match cmp {
        Cmp::Gt => x > v,
        Cmp::Ge => x >= v,
        Cmp::Lt => x < v,
        Cmp::Le => x <= v,
        Cmp::Eq => (x - v).abs() < 1e-9,
        Cmp::Between(hi) => x >= v && x <= hi,
    }
}

fn describe(cmp: Cmp, v: f64) -> String {
    match cmp {
        Cmp::Gt => format!("> {}", fmt_num(v)),
        Cmp::Ge => format!(">= {}", fmt_num(v)),
        Cmp::Lt => format!("< {}", fmt_num(v)),
        Cmp::Le => format!("<= {}", fmt_num(v)),
        Cmp::Eq => format!("= {}", fmt_num(v)),
        Cmp::Between(hi) => format!("between {} and {}", fmt_num(v), fmt_num(hi)),
    }
}

/// Facts for every table the question refers to (empty if none).
pub fn answer(question: &str, tables: &[Table]) -> Vec<TableAnswer> {
    let all: Vec<(TableAnswer, bool)> = merge_sheets(tables).iter().filter_map(|t| answer_one(question, t)).collect();
    // When some tables have rows matching the question's conditions, the
    // others only add noise.
    let any_filtered = all.iter().any(|(_, filtered)| *filtered);
    all.into_iter().filter(|(_, f)| *f || !any_filtered).map(|(a, _)| a).collect()
}

/// Sheets of one file that share the same columns become one table with a
/// "Sheet" column, so counts cover all of them.
fn merge_sheets(tables: &[Table]) -> Vec<Table> {
    let key = |x: &Table| x.headers.iter().map(|h| h.trim().to_lowercase()).collect::<Vec<_>>();
    let mut groups: Vec<Vec<&Table>> = Vec::new();
    for t in tables {
        match groups.iter_mut().find(|g| g[0].source == t.source && g[0].sheet.is_some() && t.sheet.is_some() && key(g[0]) == key(t)) {
            Some(g) => g.push(t),
            None => groups.push(vec![t]),
        }
    }
    groups
        .into_iter()
        .map(|g| {
            if g.len() == 1 {
                return g[0].clone();
            }
            let sheet_of = |x: &Table| x.sheet.clone().unwrap_or_default();
            Table {
                source: g[0].source.clone(),
                sheet: Some(g.iter().map(|t| sheet_of(t)).collect::<Vec<_>>().join(", ")),
                headers: std::iter::once("Sheet".to_string()).chain(g[0].headers.iter().cloned()).collect(),
                rows: g
                    .iter()
                    .flat_map(|t| t.rows.iter().map(move |r| std::iter::once(sheet_of(t)).chain(r.iter().cloned()).collect()))
                    .collect(),
            }
        })
        .collect()
}

/// Names in first-seen order, repeats shown once as "Name (2 rows)".
fn unique_names(names: Vec<String>) -> Vec<String> {
    let mut order: Vec<String> = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for n in names {
        let c = counts.entry(n.clone()).or_default();
        if *c == 0 {
            order.push(n);
        }
        *c += 1;
    }
    order.into_iter().map(|n| match counts[&n] { 1 => n, k => format!("{} ({} rows)", n, k) }).collect()
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{} {}", n, if n == 1 { one } else { many })
}

fn answer_one(question: &str, t: &Table) -> Option<(TableAnswer, bool)> {
    if t.rows.is_empty() || t.headers.is_empty() {
        return None;
    }
    let q = question.to_lowercase();
    let p = profile(t);
    let intent = intent(&q);
    let qwords = words(&q);

    // 1. Numeric comparisons; their numbers are not cell values.
    let cmps = comparisons(&q);
    let in_cmp = |pos: usize| cmps.iter().any(|(_, _, _, (s, e))| pos >= *s && pos < *e);

    // 2. Columns the question names. A word shared by several headers goes to
    //    the header(s) the question matches best ("expected ctc").
    let qstems: HashSet<String> = qwords.iter().map(|(_, w)| stem(w)).collect();
    let header_hits: Vec<usize> = p.cols.iter().map(|c| c.header_stems.iter().filter(|s| qstems.contains(*s)).count()).collect();
    let mut mentioned: Vec<usize> = Vec::new();
    let mut header_words: HashSet<String> = HashSet::new();
    let mut col_pos: HashMap<usize, usize> = HashMap::new();
    for (pos, w) in &qwords {
        let s = stem(w);
        // A unit inside a comparison ("9 LPA") is not a column mention, even
        // when a header contains it ("Current CTC (LPA)").
        if in_cmp(*pos) {
            continue;
        }
        if QUESTION_STOP.contains(&w.as_str()) && !p.cols.iter().any(|c| c.header_stems.len() == 1 && c.header_stems[0] == s) {
            continue;
        }
        let owners: Vec<usize> = (0..p.cols.len()).filter(|&i| p.cols[i].header_stems.contains(&s)).collect();
        let Some(best) = owners.iter().map(|&i| header_hits[i]).max() else { continue };
        for &i in owners.iter().filter(|&&i| header_hits[i] == best) {
            if !mentioned.contains(&i) {
                mentioned.push(i);
            }
            col_pos.entry(i).or_insert(*pos);
        }
        header_words.insert(s);
    }

    // 3. Cell values the question mentions. Bare numbers only count for a
    //    column the question names; each word is assigned to one column.
    let mut value_terms: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for (pos, w) in &qwords {
        let s = stem(w);
        if in_cmp(*pos) || header_words.contains(&s) || QUESTION_STOP.contains(&w.as_str()) || w.len() < 2 {
            continue;
        }
        let is_num = w.chars().all(|c| c.is_ascii_digit() || c == '.');
        let candidates: Vec<usize> = (0..p.cols.len())
            .filter(|&c| {
                if is_num && !mentioned.contains(&c) {
                    return false;
                }
                (0..t.rows.len()).any(|r| stems(cell(t, r, c)).contains(&s))
            })
            .collect();
        if candidates.is_empty() {
            continue;
        }
        let pick = candidates
            .iter()
            .copied()
            .max_by_key(|&c| {
                let matches = (0..t.rows.len()).filter(|&r| stems(cell(t, r, c)).contains(&s)).count();
                let categorical = p.cols[c].distinct <= 12.max(t.rows.len() * 3 / 10);
                // A name in the question belongs to the column that names rows,
                // not to e.g. an email column that happens to contain it.
                (mentioned.contains(&c) as usize, categorical as usize, (p.label == Some(c)) as usize, matches)
            })
            .unwrap();
        value_terms.entry(pick).or_default().push(s);
    }

    // 4. Bind each comparison to the nearest named numeric column.
    //    With no numeric column named, the unit decides ("join within 15 days"
    //    -> a notice/period column; "9 LPA" -> a CTC/salary column).
    let mut num_conds: Vec<(usize, Cmp, f64)> = Vec::new();
    for (pos, cmp, v, (s, e)) in &cmps {
        let named = col_pos
            .iter()
            .filter(|(c, _)| p.cols[**c].numeric)
            .min_by_key(|(_, cp)| (**cp as i64 - *pos as i64).unsigned_abs())
            .map(|(c, _)| *c);
        let target = named.or_else(|| {
            let span = &q[*s..*e];
            let hints: &[&str] = if Regex::new(r"\b(days?|weeks?|months?)\b").unwrap().is_match(span) {
                &["notice", "period", "day", "week", "month", "duration", "joining"]
            } else if Regex::new(r"\b(years?|yrs?)\b").unwrap().is_match(span) {
                &["experience", "exp", "year", "tenure", "age"]
            } else if Regex::new(r"\b(lpa|lakhs?|lacs?|k|percent)\b|%|budget").unwrap().is_match(span) {
                &["ctc", "salary", "lpa", "pay", "compensation", "package", "cost", "price", "amount"]
            } else {
                &[]
            };
            let hits: Vec<usize> = (0..p.cols.len())
                .filter(|&c| p.cols[c].numeric && p.cols[c].header_stems.iter().any(|h| hints.contains(&h.as_str())))
                .collect();
            // Only bind when the unit points at exactly one column.
            (hits.len() == 1).then(|| hits[0])
        });
        if let Some(c) = target {
            num_conds.push((c, *cmp, *v));
        }
    }

    let numeric_named: Vec<usize> = mentioned.iter().copied().filter(|&c| p.cols[c].numeric).collect();
    let wants_stat = intent.avg || intent.sum || intent.max || intent.min;
    if value_terms.is_empty() && num_conds.is_empty() && !(intent.count && !mentioned.is_empty()) && !(wants_stat && !numeric_named.is_empty()) && !(intent.group && !mentioned.is_empty()) {
        return None;
    }

    // 5. Filter the rows.
    let mut rows: Vec<usize> = (0..t.rows.len()).collect();
    let mut conditions: Vec<String> = Vec::new();
    // Per-value counts when one condition matched several values; kept off
    // the count line so small models don't read a part as the total.
    let mut breakdowns: Vec<String> = Vec::new();
    for (&c, terms) in &value_terms {
        let score = |r: usize| {
            let cs = stems(cell(t, r, c));
            terms.iter().filter(|s| cs.contains(s)).count()
        };
        let best = rows.iter().map(|&r| score(r)).max().unwrap_or(0);
        if best == 0 {
            rows.clear();
            break;
        }
        rows.retain(|&r| score(r) == best);
        let mut seen: BTreeMap<String, usize> = BTreeMap::new();
        for &r in &rows {
            *seen.entry(cell(t, r, c).to_string()).or_default() += 1;
        }
        let header = &p.cols[c].header;
        if seen.len() == 1 {
            conditions.push(format!("{} = \"{}\"", header, seen.keys().next().unwrap()));
        } else {
            let names: Vec<String> = seen.keys().take(8).map(|v| format!("\"{}\"", v)).collect();
            let more = if seen.len() > 8 { format!(" or {} other values", seen.len() - 8) } else { String::new() };
            conditions.push(format!("{} is {}{}", header, names.join(" / "), more));
            let mut parts: Vec<String> = seen.iter().take(8).map(|(v, n)| format!("{}: {}", v, n)).collect();
            if seen.len() > 8 {
                parts.push(format!("{} other values: {}", seen.len() - 8, seen.values().skip(8).sum::<usize>()));
            }
            breakdowns.push(format!("Breakdown of these {} rows by {}: {}.", rows.len(), header, parts.join("; ")));
        }
    }
    let mut skipped_non_numeric = Vec::new();
    for (c, cmp, v) in &num_conds {
        let before = rows.len();
        let no_number = rows.iter().filter(|&&r| compare_value(cell(t, r, *c)).is_none()).count();
        rows.retain(|&r| compare_value(cell(t, r, *c)).map_or(false, |x| passes(*cmp, x, *v)));
        conditions.push(format!("{} {}", p.cols[*c].header, describe(*cmp, *v)));
        if no_number > 0 && before > 0 {
            skipped_non_numeric.push(format!("{} no number in {} and left out.", plural(no_number, "row has", "rows have"), p.cols[*c].header));
        }
    }

    // 6. Write the facts.
    let total = t.rows.len();
    let label = p.label;
    let where_ = match &t.sheet {
        Some(s) if s.contains(", ") => format!("{} (sheets {})", t.source, s),
        Some(s) => format!("{} (sheet \"{}\")", t.source, s),
        None => t.source.clone(),
    };
    let mut out = vec![format!(
        "Calculated by the app from all {} rows of {}. These figures are exact; use them for counts, totals and lists.",
        total, where_
    )];
    if conditions.is_empty() {
        out.push(format!("Total rows: {}.", total));
    } else {
        out.push(format!("Filter: {}.", conditions.join(" AND ")));
        out.push(format!("NUMBER OF MATCHING ROWS: {} (out of {}).", rows.len(), total));
    }
    out.extend(breakdowns);
    out.extend(skipped_non_numeric);

    // Distinct entities when counting without a filter ("how many candidates").
    if intent.count && conditions.is_empty() {
        if let Some(l) = label.filter(|l| mentioned.contains(l)) {
            let vals: Vec<&str> = rows.iter().map(|&r| cell(t, r, l)).collect();
            let blank = vals.iter().filter(|v| v.is_empty()).count();
            let mut counts: HashMap<String, usize> = HashMap::new();
            for v in vals.iter().filter(|v| !v.is_empty()) {
                *counts.entry(v.to_lowercase()).or_default() += 1;
            }
            let repeated = counts.values().filter(|&&n| n > 1).count();
            let mut line = format!("Different {} values: {}", p.cols[l].header, counts.len());
            if repeated > 0 {
                line.push_str(&format!(" ({} appear more than once)", repeated));
            }
            if blank > 0 {
                line.push_str(&format!("; {} no {}", plural(blank, "row has", "rows have"), p.cols[l].header));
            }
            out.push(line + ".");
        }
    }

    // Breakdown by a named categorical column ("per location", "by status").
    let group_cols: Vec<usize> = if intent.group || (intent.count && conditions.is_empty()) || ((intent.max || intent.min) && numeric_named.is_empty()) {
        mentioned
            .iter()
            .copied()
            .filter(|&c| Some(c) != label && !p.cols[c].numeric && p.cols[c].distinct <= 30 && !value_terms.contains_key(&c))
            .collect()
    } else {
        Vec::new()
    };
    for c in group_cols {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for &r in &rows {
            let v = cell(t, r, c);
            *counts.entry(if v.is_empty() { "(blank)".into() } else { v.to_string() }).or_default() += 1;
        }
        let mut list: Vec<(String, usize)> = counts.into_iter().collect();
        list.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let s: Vec<String> = list.iter().map(|(v, n)| format!("{}: {}", v, n)).collect();
        out.push(format!("Rows by {}: {}.", p.cols[c].header, s.join("; ")));
    }

    // Statistics over named numeric columns.
    for &c in &numeric_named {
        if num_conds.iter().any(|(nc, _, _)| *nc == c) && !wants_stat {
            continue;
        }
        let vals: Vec<(usize, f64)> = rows.iter().filter_map(|&r| number(cell(t, r, c)).map(|x| (r, x))).collect();
        if vals.is_empty() || !(wants_stat || intent.list || conditions.is_empty()) {
            continue;
        }
        let h = &p.cols[c].header;
        let n = vals.len();
        let sum: f64 = vals.iter().map(|v| v.1).sum();
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for (_, x) in &vals {
            lo = lo.min(*x);
            hi = hi.max(*x);
        }
        let who = |target: f64| -> String {
            let names: Vec<String> = vals
                .iter()
                .filter(|(_, x)| (*x - target).abs() < 1e-9)
                .map(|(r, _)| label.map(|l| cell(t, *r, l).to_string()).filter(|v| !v.is_empty()).unwrap_or_else(|| format!("row {}", r + 2)))
                .collect();
            unique_names(names).into_iter().take(10).collect::<Vec<_>>().join(", ")
        };
        let mut line = format!(
            "{} over these {} rows ({} with a number): average {}, total {}, lowest {} ({}), highest {} ({}).",
            h,
            rows.len(),
            n,
            fmt_num(sum / n as f64),
            fmt_num(sum),
            fmt_num(lo),
            who(lo),
            fmt_num(hi),
            who(hi)
        );
        if n < rows.len() {
            let others: BTreeMap<&str, usize> = rows.iter().map(|&r| cell(t, r, c)).filter(|v| number(v).is_none()).fold(BTreeMap::new(), |mut m, v| {
                *m.entry(if v.is_empty() { "(blank)" } else { v }).or_default() += 1;
                m
            });
            let o: Vec<String> = others.iter().map(|(v, k)| format!("\"{}\" ({})", v, k)).collect();
            line.push_str(&format!(" Not numbers, left out: {}.", o.join(", ")));
        }
        out.push(line);
        if wants_stat && !conditions.is_empty() {
            let all: Vec<f64> = (0..total).filter_map(|r| number(cell(t, r, c))).collect();
            if !all.is_empty() {
                let (lo, hi) = all.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), x| (a.min(*x), b.max(*x)));
                out.push(format!(
                    "For comparison, {} over all {} rows ({} with a number): average {}, lowest {}, highest {}.",
                    h,
                    total,
                    all.len(),
                    fmt_num(all.iter().sum::<f64>() / all.len() as f64),
                    fmt_num(lo),
                    fmt_num(hi)
                ));
            }
        }
    }

    // The matching rows themselves.
    if !conditions.is_empty() || (intent.list && !wants_stat) {
        if rows.len() <= MAX_FULL_ROWS && !rows.is_empty() {
            out.push("Matching rows:".into());
            for &r in &rows {
                let parts: Vec<String> = t
                    .headers
                    .iter()
                    .enumerate()
                    .filter(|(c, h)| !h.trim().is_empty() && !cell(t, r, *c).is_empty())
                    .map(|(c, h)| format!("{}: {}", h.trim(), cell(t, r, c)))
                    .collect();
                out.push(format!("- {}", parts.join("; ")));
            }
        } else if let Some(l) = label {
            let mut names = unique_names(rows.iter().map(|&r| cell(t, r, l).to_string()).filter(|v| !v.is_empty()).collect());
            let more = names.len().saturating_sub(MAX_LISTED);
            names.truncate(MAX_LISTED);
            if !names.is_empty() {
                let mut line = format!("{} of these rows: {}", p.cols[l].header, names.join("; "));
                if more > 0 {
                    line.push_str(&format!(" (and {} more)", more));
                }
                out.push(line + ".");
            }
        }
    }

    let filtered = !conditions.is_empty();
    Some((TableAnswer { source: t.source.clone(), sheet: t.sheet.clone(), total_rows: total, matched_rows: rows.len(), text: out.join("\n") }, filtered))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracker() -> Table {
        let h = ["Candidate Name", "Total Experience", "Current CTC (LPA)", "Expected CTC", "Notice Period", "Location", "Remark"];
        let r = |a: &str, b: &str, c: &str, d: &str, e: &str, f: &str, g: &str| vec![a, b, c, d, e, f, g].into_iter().map(String::from).collect();
        Table {
            source: "tracker.xlsx".into(),
            sheet: Some("HR".into()),
            headers: h.iter().map(|s| s.to_string()).collect(),
            rows: vec![
                r("Karishma Shankar", "5.8", "7", "9", "Immediate", "Hyderabad", "Interview Reject"),
                r("Aditya Ratna", "6.6", "6", "8", "Immediate", "Hyderabad", "Interview Reject"),
                r("Leena Chauhan", "9", "8.5", "10", "30", "Hyderabad", "Selected"),
                r("Pooja Kumari", "6", "8", "10", "15 days", "Bangalore", "Screen Rejected"),
                r("Ravi Teja", "10", "9.5", "Mkt Std", "15", "Hyderabad", "Rejected"),
                r("Anjali M", "5", "4", "7.5", "Immediate", "Hyderabad", ""),
            ],
        }
    }

    fn ask(q: &str) -> String {
        answer(q, &[tracker()]).into_iter().map(|a| a.text).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn counts_by_cell_value() {
        let a = ask("How many candidates have an immediate notice period?");
        assert!(a.contains("Filter: Notice Period = \"Immediate\".") && a.contains("NUMBER OF MATCHING ROWS: 3 (out of 6)"), "{}", a);
    }

    #[test]
    fn stemmed_values_group_variants() {
        let a = ask("How many candidates were rejected?");
        assert!(a.contains("Remark is \"Interview Reject\" / \"Rejected\" / \"Screen Rejected\""), "{}", a);
        assert!(a.contains("NUMBER OF MATCHING ROWS: 4 (out of 6)") && a.contains("Breakdown of these 4 rows by Remark: Interview Reject: 2; Rejected: 1; Screen Rejected: 1."), "{}", a);
        let s = ask("Who was selected?");
        assert!(s.contains("Remark = \"Selected\"") && s.contains("ROWS: 1 (out of 6)") && s.contains("Leena Chauhan"), "{}", s);
    }

    #[test]
    fn numeric_comparison_binds_to_named_column() {
        let a = ask("List candidates with more than 8 years of experience");
        assert!(a.contains("Filter: Total Experience > 8.") && a.contains("ROWS: 2 (out of 6)"), "{}", a);
        assert!(a.contains("Leena Chauhan") && a.contains("Ravi Teja"), "{}", a);
        let b = ask("Which candidates expect a CTC under 9?");
        assert!(b.contains("Filter: Expected CTC < 9.") && b.contains("ROWS: 2 (out of 6)"), "{}", b);
        assert!(b.contains("no number in Expected CTC"), "{}", b);
    }

    #[test]
    fn combined_filters() {
        let a = ask("How many candidates from Hyderabad have an immediate notice period?");
        assert!(a.contains("Notice Period = \"Immediate\"") && a.contains("Location = \"Hyderabad\""), "{}", a);
        assert!(a.contains("ROWS: 3 (out of 6)"), "{}", a);
    }

    #[test]
    fn statistics_and_lookup() {
        let a = ask("What is the average total experience?");
        assert!(a.contains("Total Experience over these 6 rows (6 with a number): average 7.07"), "{}", a);
        let b = ask("What is the expected CTC of Karishma Shankar?");
        assert!(b.contains("Candidate Name = \"Karishma Shankar\"") && b.contains("ROWS: 1 (out of 6)") && b.contains("Expected CTC: 9"), "{}", b);
        let c = ask("Who has the highest current CTC?");
        assert!(c.contains("highest 9.5 (Ravi Teja)"), "{}", c);
    }

    #[test]
    fn totals_and_breakdowns() {
        let a = ask("How many candidates are there in total?");
        assert!(a.contains("Total rows: 6") && a.contains("Different Candidate Name values: 6"), "{}", a);
        let b = ask("How many candidates per location?");
        assert!(b.contains("Rows by Location: Hyderabad: 5; Bangalore: 1"), "{}", b);
    }

    #[test]
    fn unrelated_questions_give_nothing() {
        assert!(ask("What is the capital of France?").is_empty());
        assert!(ask("Summarize this document").is_empty());
    }

    #[test]
    fn names_match_the_label_column() {
        let mut t = tracker();
        t.headers.push("Email".into());
        for r in t.rows.iter_mut() {
            let e = format!("{}@mail.com", r[0].to_lowercase().replace(' ', "."));
            r.push(e);
        }
        let a = answer("What is Anjali's notice period?", &[t]).into_iter().map(|a| a.text).collect::<String>();
        assert!(a.contains("Candidate Name = \"Anjali M\""), "{}", a);
    }

    #[test]
    fn same_column_sheets_are_merged() {
        let mut a = tracker();
        let mut b = tracker();
        b.sheet = Some("Extra".into());
        b.rows.truncate(2);
        a.rows.truncate(4);
        let out = answer("How many candidates have an immediate notice period?", &[a, b]);
        assert_eq!(out.len(), 1);
        assert!(out[0].text.contains("sheets HR, Extra") && out[0].text.contains("ROWS: 4 (out of 6)"), "{}", out[0].text);
    }

    #[test]
    fn scenario_limits_and_units() {
        let a = ask("Our budget for this role is 9 LPA. Which candidates fit within the budget based on expected CTC?");
        assert!(a.contains("Filter: Expected CTC <= 9.") && a.contains("ROWS: 3 (out of 6)"), "{}", a);
        let b = ask("We need someone who can join within 15 days. Who can we consider?");
        assert!(b.contains("Filter: Notice Period <= 15.") && b.contains("ROWS: 5 (out of 6)"), "{}", b);
        assert!(!b.contains("7 days"), "{}", b);
    }

    #[test]
    fn comparison_with_overall_average() {
        let a = ask("Leena Chauhan asked for 10. Is that higher than the average expected CTC?");
        assert!(a.contains("For comparison, Expected CTC over all 6 rows (5 with a number): average 8.9"), "{}", a);
    }

    #[test]
    fn number_parsing() {
        assert_eq!(number("7 days"), Some(7.0));
        assert_eq!(number("1,200"), Some(1200.0));
        assert_eq!(number("Mkt Std"), None);
        assert_eq!(words("CTC 7.5 lakh"), vec![(0, "ctc".into()), (4, "7.5".into()), (8, "lakh".into())]);
    }
}
