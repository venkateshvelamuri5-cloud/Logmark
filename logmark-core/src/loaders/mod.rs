//! Document loaders: turn a file on disk into plain-text sections that keep
//! their location (PDF page, spreadsheet sheet) so answers can cite them.

use std::io::Read;
use std::path::Path;

use regex::Regex;

mod ocr;

#[derive(Debug, Clone)]
pub struct Section {
    pub text: String,
    pub page: Option<u32>,
    pub sheet: Option<String>,
}

impl Section {
    fn plain(text: String) -> Self {
        Section { text, page: None, sheet: None }
    }
}

pub const SUPPORTED: &[&str] = &["pdf", "docx", "xlsx", "xlsm", "xls", "ods", "csv", "tsv", "txt", "md", "json"];

/// Lowercased extension of `path`, or `hint` when given.
pub fn detect_ext(path: &Path, hint: Option<&str>) -> String {
    hint.map(|h| h.trim_start_matches('.').to_lowercase())
        .filter(|h| !h.is_empty())
        .or_else(|| path.extension().map(|e| e.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

/// Extract text sections from a file. Empty sections are dropped.
pub fn load_file(path: &Path, ext_hint: Option<&str>) -> Result<Vec<Section>, String> {
    let ext = detect_ext(path, ext_hint);
    let sections = match ext.as_str() {
        "pdf" => load_pdf(path)?,
        "docx" => vec![Section::plain(load_docx(path)?)],
        "xlsx" | "xlsm" | "xls" | "ods" => load_spreadsheet(path)?,
        "csv" => vec![Section::plain(rows_to_text(&read_delimited(path, b',')?))],
        "tsv" => vec![Section::plain(rows_to_text(&read_delimited(path, b'\t')?))],
        "txt" | "md" | "json" | "" => vec![Section::plain(read_text(path)?)],
        other => return Err(format!("Unsupported file type '.{}'. Supported: {}", other, SUPPORTED.join(", "))),
    };
    Ok(sections.into_iter().filter(|s| !s.text.trim().is_empty()).collect())
}

fn read_text(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

fn load_pdf(path: &Path) -> Result<Vec<Section>, String> {
    let mut pages = match pdf_extract::extract_text_by_pages(path) {
        Ok(pages) => strip_repeated_lines(pages),
        // Unparseable text layer: OCR every page instead.
        Err(e) => {
            let count = ocr::pdf_page_count(path).map_err(|_| format!("PDF extraction failed: {}", e))?;
            vec![String::new(); count as usize]
        }
    };

    // Pages without a text layer (scans, "Print to PDF") are read with OCR.
    let blank: Vec<u32> = pages
        .iter()
        .enumerate()
        .filter(|(_, t)| t.chars().filter(|c| !c.is_whitespace()).count() < ocr::MIN_PAGE_CHARS)
        .map(|(i, _)| i as u32 + 1)
        .collect();
    if !blank.is_empty() {
        match ocr::ocr_pdf_pages(path, &blank) {
            Ok(read) => {
                for (p, text) in read {
                    pages[p as usize - 1] = text;
                }
            }
            // Only fatal when OCR was the sole source of text.
            Err(e) if blank.len() == pages.len() => return Err(e),
            Err(e) => eprintln!("[logmark-core] {}", e),
        }
    }

    Ok(pages
        .into_iter()
        .enumerate()
        .map(|(i, text)| Section { text, page: Some(i as u32 + 1), sheet: None })
        .collect())
}

fn boilerplate_key(line: &str) -> String {
    line.to_lowercase()
        .chars()
        .filter(|c| !c.is_ascii_digit())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Drops running headers/footers: short lines near the top or bottom of a page
/// that repeat on 4+ pages (page numbers ignored). Chapter/part headings are
/// kept even when repeated.
fn strip_repeated_lines(pages: Vec<String>) -> Vec<String> {
    const TOP: usize = 4;
    const BOTTOM: usize = 14;
    if pages.len() < 8 {
        return pages;
    }
    let edge_lines = |page: &str| -> Vec<(usize, String)> {
        let lines: Vec<(usize, &str)> = page.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()).collect();
        let n = lines.len();
        lines
            .into_iter()
            .enumerate()
            .filter(|(k, _)| *k < TOP || *k + BOTTOM >= n)
            .map(|(_, (i, l))| (i, l.trim().to_string()))
            .collect()
    };
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for page in &pages {
        let mut seen = std::collections::HashSet::new();
        for (_, line) in edge_lines(page) {
            let key = boilerplate_key(&line);
            if !key.is_empty() && seen.insert(key.clone()) {
                *counts.entry(key).or_insert(0) += 1;
            }
        }
    }
    let is_boilerplate = |line: &str| {
        let key = boilerplate_key(line);
        if key.is_empty() {
            // Bare page numbers.
            return line.chars().any(|c| c.is_ascii_digit()) && line.len() <= 6;
        }
        line.split_whitespace().count() <= 12
            && counts.get(&key).copied().unwrap_or(0) >= 4
            && !crate::chunker::chapter_re().is_match(line)
    };
    pages
        .into_iter()
        .map(|page| {
            let drop: std::collections::HashSet<usize> =
                edge_lines(&page).into_iter().filter(|(_, l)| is_boilerplate(l)).map(|(i, _)| i).collect();
            page.lines().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, l)| l).collect::<Vec<_>>().join("\n")
        })
        .collect()
}

/// Reads word/document.xml from the .docx zip and keeps paragraph breaks,
/// tabs, table cells and heading levels (as markdown `#` so the semantic
/// chunker can split on them).
pub fn load_docx(path: &Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("Cannot open {}: {}", path.display(), e))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Not a valid .docx file: {}", e))?;
    let mut xml = String::new();
    archive
        .by_name("word/document.xml")
        .map_err(|_| "Not a valid .docx file: word/document.xml missing".to_string())?
        .read_to_string(&mut xml)
        .map_err(|e| format!("Cannot read .docx body: {}", e))?;
    Ok(docx_xml_to_text(&xml))
}

fn docx_xml_to_text(xml: &str) -> String {
    let heading = Regex::new(r#"<w:pStyle w:val="(?i:heading|titre|title)\s*(\d?)""#).unwrap();
    let token = Regex::new(r"(?s)<w:t(?:\s[^>]*)?>(.*?)</w:t>|<w:tab/>|<w:br[^>]*/>|</w:tc>").unwrap();

    let mut out = String::new();
    for para in xml.split("</w:p>") {
        let mut line = String::new();
        for cap in token.captures_iter(para) {
            match cap.get(1) {
                Some(t) => line.push_str(&unescape_xml(t.as_str())),
                None => {
                    let tag = cap.get(0).map(|m| m.as_str()).unwrap_or("");
                    if tag.starts_with("</w:tc") {
                        line.push_str(" | ");
                    } else if tag.starts_with("<w:br") {
                        line.push('\n');
                    } else {
                        line.push('\t');
                    }
                }
            }
        }
        let line = line.trim().trim_end_matches('|').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(h) = heading.captures(para) {
            let level = h.get(1).and_then(|m| m.as_str().parse::<usize>().ok()).unwrap_or(1).clamp(1, 6);
            out.push_str(&"#".repeat(level));
            out.push(' ');
        }
        out.push_str(line);
        out.push_str("\n\n");
    }
    out
}

fn unescape_xml(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let Some(end) = rest.find(';') else { break };
        let entity = &rest[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            e if e.starts_with("#x") => u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Header row plus data rows, as read from a CSV/TSV or a sheet.
pub struct Table {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

pub fn read_delimited(path: &Path, delimiter: u8) -> Result<Table, String> {
    let text = read_text(path)?;
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .has_headers(false)
        .from_reader(text.as_bytes());
    let mut records = reader.records();
    let headers = match records.next() {
        Some(r) => r.map_err(|e| format!("CSV parse error: {}", e))?.iter().map(|h| h.trim().to_string()).collect(),
        None => Vec::new(),
    };
    let mut rows = Vec::new();
    for r in records {
        let r = r.map_err(|e| format!("CSV parse error: {}", e))?;
        rows.push(r.iter().map(|v| v.trim().to_string()).collect());
    }
    Ok(Table { headers, rows })
}

/// Every non-empty sheet of a workbook, first non-empty row used as header.
pub fn read_workbook(path: &Path) -> Result<Vec<(String, Table)>, String> {
    use calamine::{open_workbook_auto, DataType, Reader};
    let mut workbook = open_workbook_auto(path).map_err(|e| format!("Cannot open workbook: {}", e))?;
    let mut tables = Vec::new();
    for name in workbook.sheet_names().to_owned() {
        let Some(Ok(range)) = workbook.worksheet_range(&name) else { continue };
        let mut rows = range.rows().filter(|r| r.iter().any(|c| !c.is_empty()));
        let Some(header) = rows.next() else { continue };
        let cell = |c: &DataType| match c {
            DataType::Empty => String::new(),
            DataType::DateTime(serial) => excel_date(*serial),
            other => other.to_string().replace('\u{a0}', " ").trim().to_string(),
        };
        let headers = header.iter().map(cell).collect();
        let rows = rows.map(|r| r.iter().map(cell).collect()).collect();
        tables.push((name, Table { headers, rows }));
    }
    Ok(tables)
}

/// Excel date serial (1900 date system) as "YYYY-MM-DD", plus " HH:MM" when
/// it carries a time of day. Serial 25569 is 1970-01-01.
fn excel_date(serial: f64) -> String {
    if !serial.is_finite() || serial < 1.0 {
        return serial.to_string();
    }
    let days = serial.floor() as i64 - 25569;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    let minutes = ((serial - serial.floor()) * 1440.0).round() as i64;
    if minutes > 0 && minutes < 1440 {
        format!("{:04}-{:02}-{:02} {:02}:{:02}", y, m, d, minutes / 60, minutes % 60)
    } else {
        format!("{:04}-{:02}-{:02}", y, m, d)
    }
}

/// The tables in a spreadsheet or CSV file, for exact answers
/// (`crate::tables`). Empty for other file types.
pub fn load_tables(path: &Path, ext_hint: Option<&str>, source: &str) -> Result<Vec<crate::tables::Table>, String> {
    let table = |sheet: Option<String>, t: Table| crate::tables::Table { source: source.to_string(), sheet, headers: t.headers, rows: t.rows };
    Ok(match detect_ext(path, ext_hint).as_str() {
        "xlsx" | "xlsm" | "xls" | "ods" => read_workbook(path)?.into_iter().map(|(name, t)| table(Some(name.trim().to_string()), t)).collect(),
        "csv" => vec![table(None, read_delimited(path, b',')?)],
        "tsv" => vec![table(None, read_delimited(path, b'\t')?)],
        _ => Vec::new(),
    }
    .into_iter()
    .filter(|t| !t.rows.is_empty())
    .collect())
}

fn load_spreadsheet(path: &Path) -> Result<Vec<Section>, String> {
    Ok(read_workbook(path)?
        .into_iter()
        .map(|(name, table)| Section { text: rows_to_text(&table), page: None, sheet: Some(name.trim().to_string()) })
        .collect())
}

/// One paragraph per row as "Header: value; Header: value" so each row stays
/// self-describing after chunking.
fn rows_to_text(table: &Table) -> String {
    let mut out = String::new();
    for row in &table.rows {
        let mut parts = Vec::new();
        for (i, value) in row.iter().enumerate() {
            if value.is_empty() {
                continue;
            }
            match table.headers.get(i).filter(|h| !h.is_empty()) {
                Some(h) => parts.push(format!("{}: {}", h, value)),
                None => parts.push(value.clone()),
            }
        }
        if !parts.is_empty() {
            out.push_str(&parts.join("; "));
            out.push_str("\n\n");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docx_paragraphs_headings_and_entities() {
        let xml = r#"<w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Leave Policy</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Staff get 20 days &amp; </w:t></w:r><w:r><w:t>carry over 5.</w:t></w:r></w:p></w:body>"#;
        assert_eq!(docx_xml_to_text(xml), "## Leave Policy\n\nStaff get 20 days & carry over 5.\n\n");
    }

    #[test]
    fn excel_date_serials() {
        assert_eq!(excel_date(25569.0), "1970-01-01");
        assert_eq!(excel_date(46119.0), "2026-04-07");
        assert_eq!(excel_date(45351.0), "2024-02-29");
        assert_eq!(excel_date(46119.5), "2026-04-07 12:00");
    }

    #[test]
    fn csv_keeps_quoted_commas() {
        let dir = std::env::temp_dir().join(format!("lc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.csv");
        std::fs::write(&p, "Name,City\n\"Ravi\",\"Hyderabad, India\"\n").unwrap();
        let t = read_delimited(&p, b',').unwrap();
        assert_eq!(t.rows[0], vec!["Ravi", "Hyderabad, India"]);
        assert_eq!(rows_to_text(&t), "Name: Ravi; City: Hyderabad, India\n\n");
        std::fs::remove_dir_all(dir).ok();
    }
}
