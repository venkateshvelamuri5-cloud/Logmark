use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

use crate::chunkers::{Chunk, ChunkMetadata};

#[derive(Serialize)]
pub struct ChunkResult {
    pub status: String,
    pub chunks: Vec<Chunk>,
}

pub fn chunk_text(text: &str, strategy: &str, wpc: usize, metadata: ChunkMetadata) -> ChunkResult {
    let chunks = match strategy {
        "dense" | "dense_passage" => chunk_dense(text, wpc, &metadata),
        "semantic" | "semantic_boundary" => semantic_chunks(&[Segment { text, page: metadata.page }], wpc, true)
            .into_iter()
            .map(|c| Chunk { text: c.text, metadata: Some(ChunkMetadata { heading: c.heading, ..metadata.clone() }) })
            .collect(),
        "recursive" | _ => chunk_recursive(text, wpc, &metadata),
    };

    ChunkResult {
        status: "success".to_string(),
        chunks,
    }
}

fn chunk_dense(text: &str, wpc: usize, metadata: &ChunkMetadata) -> Vec<Chunk> {
    let words: Vec<&str> = text.split_whitespace().collect();
    let step = (wpc as f64 * 0.75) as usize; // 25% overlap
    let step = if step == 0 { 1 } else { step };

    let mut chunks = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let end = std::cmp::min(i + wpc, words.len());
        chunks.push(Chunk { text: words[i..end].join(" "), metadata: Some(metadata.clone()) });
        if end == words.len() {
            break;
        }
        i += step;
    }
    chunks
}

fn chunk_recursive(text: &str, wpc: usize, metadata: &ChunkMetadata) -> Vec<Chunk> {
    let mut chunks = crate::chunkers::chunk_text_recursive(text, wpc);
    for chunk in &mut chunks {
        chunk.metadata = Some(metadata.clone());
    }
    chunks
}

// ---------------------------------------------------------------------------
// Semantic chunking
//
// Text is split into paragraphs and sentences, headings are tracked as a path
// (e.g. "THE CODE ON WAGES, 2019 > CHAPTER II MINIMUM WAGES > Section 5"), and
// chunks are packed from whole sentences to ~`wpc` words, preferring to break
// where a new section starts. Consecutive chunks share their last 1-2
// sentences. A chunk never spans two chapters/parts.
// ---------------------------------------------------------------------------

/// A piece of source text and the page it came from.
pub struct Segment<'a> {
    pub text: &'a str,
    pub page: Option<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SemChunk {
    pub text: String,
    /// Heading path, e.g. "CHAPTER II MINIMUM WAGES > Section 5".
    pub heading: Option<String>,
    pub page_start: Option<u32>,
    pub page_end: Option<u32>,
    /// Bytes at the start of `text` repeated from the previous chunk.
    pub overlap: usize,
}

const OVERLAP_MAX_WORDS: usize = 50;

struct Para {
    text: String,
    page: Option<u32>,
}

#[derive(Clone)]
struct Sent {
    text: String,
    words: usize,
    page: Option<u32>,
    para: usize,
    /// (level-1 title, level-2 chapter/part) this sentence sits under.
    outer: (String, String),
    section: Option<String>,
    section_start: bool,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).unwrap())
}

pub(crate) fn chapter_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"^(?:CHAPTER|Chapter|PART|Part)\s+[IVXLCDM\d]+[A-Z]?\b|^(?:THE\s+\w+\s+)?SCHEDULE\b")
}

fn section_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"^(?:(\d{1,3}[A-Z]?)\.\s+\S|(?:Section|SECTION|Sec\.)\s+(\d{1,3}[A-Z]?)\b)")
}

fn act_title_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"\b(?:CODE|ACT|RULES|POLICY|HANDBOOK|MANUAL|AGREEMENT)\b")
}

/// All letters uppercase, at least 3 letters, short.
fn is_caps_line(s: &str) -> bool {
    let letters: Vec<char> = s.chars().filter(|c| c.is_alphabetic()).collect();
    letters.len() >= 3
        && letters.iter().all(|c| !c.is_lowercase())
        && s.split_whitespace().count() <= 14
        && s.len() <= 120
}

/// Numbered short heading like "1. Introduction" or "2.3 Leave Policy".
fn is_numbered_heading(s: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    let r = re(&R, r"^\d{1,2}(?:\.\d{1,2})*\.?\s+[A-Z]");
    r.is_match(s) && s.split_whitespace().count() <= 8 && !s.ends_with(['.', ';', ',', ':'])
}

fn ends_sentence(s: &str) -> bool {
    s.trim_end().ends_with(['.', '?', '!', ':', ';', '"', '\u{201d}', ')', '\u{2014}', '-'])
}

/// Paragraphs from segments: blank-line separated, wrapped lines joined, and a
/// paragraph continued on the next page (no closing punctuation, next starts
/// lowercase) merged back together.
fn paragraphs(segments: &[Segment]) -> Vec<Para> {
    static BLANK: OnceLock<Regex> = OnceLock::new();
    let blank = re(&BLANK, r"\n[ \t\r]*\n");
    let mut out: Vec<Para> = Vec::new();
    for seg in segments {
        for raw in blank.split(seg.text) {
            let mut text = String::new();
            for line in raw.lines().map(str::trim).filter(|l| !l.is_empty()) {
                if text.is_empty() {
                    text.push_str(line);
                } else if text.ends_with('-') && line.starts_with(|c: char| c.is_lowercase()) {
                    text.push_str(line);
                } else {
                    text.push(' ');
                    text.push_str(line);
                }
            }
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if text.is_empty() {
                continue;
            }
            if let Some(prev) = out.last_mut() {
                let starts_lower = text.starts_with(|c: char| c.is_lowercase());
                if starts_lower && !ends_sentence(&prev.text) && !text.starts_with('#') {
                    prev.text.push(' ');
                    prev.text.push_str(&text);
                    continue;
                }
            }
            out.push(Para { text, page: seg.page });
        }
    }
    out
}

const ABBREVIATIONS: &[&str] = &[
    "no", "nos", "sec", "secs", "cl", "art", "arts", "rs", "dr", "mr", "mrs", "ms", "st", "vs", "viz", "i.e", "e.g",
    "govt", "dept", "co", "ltd", "inc", "jr", "sr", "fig", "ch", "pp", "vol", "para", "paras", "sub", "approx", "est",
    "u/s", "w.e.f", "ref", "s", "r",
];

/// Splits a paragraph into sentences at . ? ! followed by whitespace and an
/// uppercase letter, digit, quote or bracket. Abbreviations, initials and a
/// leading clause number ("5. No employer ...") are not treated as ends.
pub fn split_sentences(p: &str) -> Vec<String> {
    let chars: Vec<(usize, char)> = p.char_indices().collect();
    let mut out = Vec::new();
    let mut start = 0usize;
    for (k, &(i, c)) in chars.iter().enumerate() {
        if !matches!(c, '.' | '?' | '!') {
            continue;
        }
        let Some(&(_, next)) = chars.get(k + 1) else { continue };
        if !next.is_whitespace() {
            continue;
        }
        let after = chars[k + 1..].iter().map(|&(_, c)| c).find(|c| !c.is_whitespace());
        let Some(after) = after else { continue };
        if !(after.is_uppercase() || after.is_ascii_digit() || matches!(after, '(' | '"' | '\u{201c}' | '[')) {
            continue;
        }
        if c == '.' {
            let token = p[start..i].rsplit(char::is_whitespace).next().unwrap_or("");
            let bare = token.trim_start_matches(['(', '"', '\u{201c}', '[']).to_lowercase();
            let first_token = p[start..i].trim().split_whitespace().count() <= 1;
            let is_abbrev = ABBREVIATIONS.contains(&bare.as_str())
                || (bare.chars().count() == 1 && bare.chars().all(char::is_alphabetic));
            let is_clause_number = first_token && !bare.is_empty() && bare.chars().all(|c| c.is_ascii_alphanumeric()) && bare.chars().next().map_or(false, |c| c.is_ascii_digit());
            if is_abbrev || is_clause_number {
                continue;
            }
        }
        let end = i + c.len_utf8();
        let s = p[start..end].trim();
        if !s.is_empty() {
            out.push(s.to_string());
        }
        start = end;
    }
    let tail = p[start..].trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

/// Breaks a sentence longer than `max` words at ; / : / — and then by words.
fn split_long(s: &str, max: usize) -> Vec<String> {
    if s.split_whitespace().count() <= max {
        return vec![s.to_string()];
    }
    let mut parts = Vec::new();
    let mut cur = String::new();
    for piece in s.split_inclusive([';', '\u{2014}', ':']) {
        if !cur.is_empty() && cur.split_whitespace().count() + piece.split_whitespace().count() > max {
            parts.push(std::mem::take(&mut cur));
        }
        cur.push_str(piece);
    }
    if !cur.trim().is_empty() {
        parts.push(cur);
    }
    let mut out = Vec::new();
    for part in parts {
        let words: Vec<&str> = part.split_whitespace().collect();
        for w in words.chunks(max) {
            out.push(w.join(" "));
        }
    }
    out
}

fn heading_path(outer: &(String, String), sections: &[&str]) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if !outer.0.is_empty() {
        parts.push(outer.0.clone());
    }
    if !outer.1.is_empty() {
        parts.push(outer.1.clone());
    }
    match sections {
        [] => {}
        [one] => parts.push(format!("Section {}", one)),
        [first, .., last] => parts.push(format!("Sections {}\u{2013}{}", first, last)),
    }
    (!parts.is_empty()).then(|| parts.join(" > "))
}

/// Heading-aware, sentence-aware chunking over one document. `split` = false
/// keeps each paragraph whole (used for spreadsheet rows).
pub fn semantic_chunks(segments: &[Segment], wpc: usize, split: bool) -> Vec<SemChunk> {
    let target = wpc.max(30);
    let hard_max = target + target / 2;

    // 1. Classify paragraphs into headings and sentences.
    let mut sents: Vec<Sent> = Vec::new();
    let mut level1 = String::new();
    let mut level2 = String::new();
    let mut level2_needs_title = false;
    let mut section: Option<String> = None;
    for (pi, para) in paragraphs(segments).into_iter().enumerate() {
        let t = para.text.as_str();
        if let Some(h) = t.strip_prefix('#') {
            let depth = 1 + h.chars().take_while(|&c| c == '#').count();
            let title = h.trim_start_matches('#').trim().to_string();
            if depth <= 1 {
                level1 = title;
                level2.clear();
            } else {
                level2 = title;
            }
            level2_needs_title = false;
            section = None;
            continue;
        }
        if chapter_re().is_match(t) && t.split_whitespace().count() <= 14 {
            level2 = t.to_string();
            level2_needs_title = t.split_whitespace().count() <= 2;
            section = None;
            continue;
        }
        if is_caps_line(t) {
            // Registration numbers, mastheads etc. are noise, not headings.
            if t.contains('/') || t.chars().filter(|c| c.is_ascii_digit()).count() > 6 {
                continue;
            }
            if level2_needs_title {
                level2.push(' ');
                level2.push_str(t);
                level2_needs_title = false;
            } else if act_title_re().is_match(t) {
                level1 = t.to_string();
                level2.clear();
                section = None;
            } else {
                level2 = t.to_string();
                section = None;
            }
            continue;
        }
        if is_numbered_heading(t) {
            level2 = t.to_string();
            level2_needs_title = false;
            section = None;
            continue;
        }
        level2_needs_title = false;

        let mut section_start = false;
        if let Some(caps) = section_re().captures(t) {
            if let Some(n) = caps.get(1).or_else(|| caps.get(2)) {
                section = Some(n.as_str().to_string());
                section_start = true;
            }
        }
        let pieces = if split { split_sentences(t) } else { vec![t.to_string()] };
        for (k, s) in pieces.iter().enumerate() {
            for piece in split_long(s, hard_max) {
                let words = piece.split_whitespace().count();
                sents.push(Sent {
                    text: piece,
                    words,
                    page: para.page,
                    para: pi,
                    outer: (level1.clone(), level2.clone()),
                    section: section.clone(),
                    section_start: section_start && k == 0,
                });
            }
        }
    }

    // 2. Pack sentences into chunks.
    let mut out = Vec::new();
    let mut cur: Vec<Sent> = Vec::new();
    let mut carried = 0usize; // leading sentences in `cur` that are overlap

    fn emit(cur: &[Sent], carried: usize, out: &mut Vec<SemChunk>) {
        if cur.len() <= carried {
            return;
        }
        let mut text = String::new();
        let mut overlap = 0;
        for (i, s) in cur.iter().enumerate() {
            if i > 0 {
                text.push_str(if cur[i - 1].para == s.para { " " } else { "\n" });
            }
            if i == carried && i > 0 {
                overlap = text.len();
            }
            text.push_str(&s.text);
        }
        let new = &cur[carried..];
        let mut sections: Vec<&str> = Vec::new();
        for s in new {
            if let Some(sec) = s.section.as_deref() {
                if !sections.contains(&sec) {
                    sections.push(sec);
                }
            }
        }
        out.push(SemChunk {
            text,
            heading: heading_path(&new[0].outer, &sections),
            page_start: new[0].page,
            page_end: new.last().and_then(|s| s.page),
            overlap,
        });
    }

    fn carry(cur: &[Sent]) -> Vec<Sent> {
        let mut keep: Vec<Sent> = Vec::new();
        let mut words = 0;
        for s in cur.iter().rev().take(2) {
            if words + s.words > OVERLAP_MAX_WORDS {
                break;
            }
            words += s.words;
            keep.insert(0, s.clone());
        }
        // Never carry the whole chunk forward.
        if keep.len() >= cur.len() {
            keep.clear();
        }
        keep
    }

    for s in sents {
        let new_words: usize = cur[carried..].iter().map(|x| x.words).sum();
        let cur_words: usize = cur.iter().map(|x| x.words).sum();
        if !cur.is_empty() && cur[carried.min(cur.len() - 1)].outer != s.outer {
            emit(&cur, carried, &mut out);
            cur.clear();
            carried = 0;
        } else if new_words > 0
            && ((s.section_start && new_words * 10 >= target * 6) || cur_words + s.words > hard_max)
        {
            emit(&cur, carried, &mut out);
            let keep = carry(&cur);
            carried = keep.len();
            cur = keep;
        }
        cur.push(s);
        let new_words: usize = cur[carried..].iter().map(|x| x.words).sum();
        if new_words >= target {
            emit(&cur, carried, &mut out);
            let keep = carry(&cur);
            carried = keep.len();
            cur = keep;
        }
    }
    emit(&cur, carried, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(text: &str) -> Vec<SemChunk> {
        semantic_chunks(&[Segment { text, page: Some(1) }], 30, true)
    }

    #[test]
    fn sentences_respect_abbreviations_and_clause_numbers() {
        let s = split_sentences("5. No employer shall pay less than Rs. 100 under sec. 6 of the Act. See Dr. Rao. Done.");
        assert_eq!(s, vec!["5. No employer shall pay less than Rs. 100 under sec. 6 of the Act.", "See Dr. Rao.", "Done."]);
    }

    #[test]
    fn never_splits_mid_sentence() {
        let text = (0..40)
            .map(|i| format!("Sentence number {} talks about wages and leave for workers.", i))
            .collect::<Vec<_>>()
            .join(" ");
        let chunks = seg(&text);
        assert!(chunks.len() > 3);
        for c in &chunks {
            assert!(c.text.starts_with("Sentence number"), "{}", c.text);
            assert!(c.text.ends_with("workers."), "{}", c.text);
        }
    }

    #[test]
    fn consecutive_chunks_overlap_by_a_sentence() {
        let text = (0..40)
            .map(|i| format!("Sentence number {} talks about wages and leave for workers.", i))
            .collect::<Vec<_>>()
            .join(" ");
        let chunks = seg(&text);
        for pair in chunks.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            assert!(b.overlap > 0);
            let shared = b.text[..b.overlap].trim();
            assert!(a.text.ends_with(shared), "'{}' should end with '{}'", a.text, shared);
        }
        assert_eq!(chunks[0].overlap, 0);
    }

    #[test]
    fn heading_path_and_pages() {
        let page1 = "THE CODE ON WAGES, 2019\n\nCHAPTER II\n\nMINIMUM WAGES\n\n5. No employer shall pay to any employee wages less than the minimum rate of wages.";
        let page2 = "6. (1) The appropriate Government shall fix the minimum rate of wages payable to employees.";
        let chunks = semantic_chunks(&[Segment { text: page1, page: Some(14) }, Segment { text: page2, page: Some(15) }], 150, true);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].heading.as_deref(), Some("THE CODE ON WAGES, 2019 > CHAPTER II MINIMUM WAGES > Sections 5\u{2013}6"));
        assert_eq!((chunks[0].page_start, chunks[0].page_end), (Some(14), Some(15)));
        assert!(!chunks[0].text.contains("CHAPTER"));
    }

    #[test]
    fn chapters_are_not_mixed() {
        let text = "CHAPTER I\n\nPRELIMINARY\n\nThis is the first chapter text.\n\nCHAPTER II\n\nMINIMUM WAGES\n\nThis is the second chapter text.";
        let chunks = seg(text);
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].heading.as_deref().unwrap().contains("PRELIMINARY"));
        assert!(chunks[1].heading.as_deref().unwrap().contains("MINIMUM WAGES"));
        assert_eq!(chunks[1].overlap, 0);
    }

    #[test]
    fn page_break_mid_sentence_is_rejoined() {
        let chunks = semantic_chunks(
            &[Segment { text: "Wages shall be paid to the", page: Some(3) }, Segment { text: "employee within seven days.", page: Some(4) }],
            150,
            true,
        );
        assert_eq!(chunks[0].text, "Wages shall be paid to the employee within seven days.");
    }
}
