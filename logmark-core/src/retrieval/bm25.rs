use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

const STOP_WORDS: &[&str] = &[
    "a", "the", "and", "but", "or", "for", "nor", "so", "yet", "at", "by", "in", "of", "on",
    "to", "up", "as", "is", "it", "its", "be", "was", "are", "has", "had", "do", "did", "not",
    "with", "this", "that", "from", "have", "will", "your", "they", "their", "an", "about",
    "also", "into", "than", "then", "when", "what", "which", "who", "how", "can", "could",
    "would", "should", "may", "might",
];

/// Bump when `tokenize` changes so stored term counts are rebuilt.
pub const TOKENIZER_VERSION: u32 = 4;

const K1: f64 = 1.2;
const B: f64 = 0.75;

/// Light suffix folding so "wages"/"wage", "employees"/"employee",
/// "needed"/"need" and "working"/"work" match. Applied to both documents and
/// queries, so over-stemming ("required" -> "requir") is harmless.
fn stem(t: &str) -> String {
    let n = t.chars().count();
    if !t.is_ascii() || t.chars().any(|c| c.is_ascii_digit()) {
        return t.to_string();
    }
    if n > 5 && t.ends_with("ing") {
        return t[..t.len() - 3].to_string();
    }
    if n > 5 && t.ends_with("ed") {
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

/// "crèche" and "creche" should be the same word.
fn fold_accent(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'è' | 'é' | 'ê' | 'ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' => 'i',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' => 'o',
        'ù' | 'ú' | 'û' | 'ü' => 'u',
        'ç' => 'c',
        'ñ' => 'n',
        other => other,
    }
}

pub fn tokenize(text: &str) -> Vec<String> {
    let cleaned: String = text
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { fold_accent(c) } else { ' ' })
        .collect();
    cleaned
        .split_whitespace()
        .filter(|t| t.chars().count() >= 2 && !STOP_WORDS.contains(t))
        .map(stem)
        .collect()
}

/// Term counts of one chunk, as stored in terms.<gen>.jsonl.
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct TermCounts {
    pub n: u32,
    pub tf: Vec<(String, u32)>,
}

pub fn term_counts(text: &str) -> TermCounts {
    let toks = tokenize(text);
    let mut tf: HashMap<String, u32> = HashMap::new();
    for t in &toks {
        *tf.entry(t.clone()).or_insert(0) += 1;
    }
    let mut tf: Vec<(String, u32)> = tf.into_iter().collect();
    tf.sort();
    TermCounts { n: toks.len() as u32, tf }
}

/// Inverted index built from stored term counts, so a query never re-reads or
/// re-tokenises the corpus text.
#[derive(Default)]
pub struct Bm25Index {
    postings: HashMap<String, Vec<(u32, u32)>>,
    lens: Vec<u32>,
    avg_len: f64,
}

impl Bm25Index {
    pub fn build<I: IntoIterator<Item = TermCounts>>(docs: I) -> Self {
        let mut postings: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
        let mut lens = Vec::new();
        for (i, d) in docs.into_iter().enumerate() {
            lens.push(d.n);
            for (term, f) in d.tf {
                postings.entry(term).or_default().push((i as u32, f));
            }
        }
        let avg_len = if lens.is_empty() { 1.0 } else { (lens.iter().map(|&l| l as f64).sum::<f64>() / lens.len() as f64).max(1.0) };
        Bm25Index { postings, lens, avg_len }
    }

    pub fn idf(&self, term: &str) -> f64 {
        let n = self.lens.len() as f64;
        let d = self.postings.get(term).map_or(0, |p| p.len()) as f64;
        ((n - d + 0.5) / (d + 0.5) + 1.0).ln()
    }

    /// (doc index, score) for docs sharing a term with the query, best first.
    pub fn search(&self, query: &str) -> Vec<(usize, f64)> {
        let terms: HashSet<String> = tokenize(query).into_iter().collect();
        let mut scores: HashMap<u32, f64> = HashMap::new();
        for term in &terms {
            let Some(list) = self.postings.get(term) else { continue };
            let idf = self.idf(term);
            for &(doc, f) in list {
                let f = f as f64;
                let len = self.lens[doc as usize] as f64;
                *scores.entry(doc).or_insert(0.0) += idf * (f * (K1 + 1.0)) / (f + K1 * (1.0 - B + B * len / self.avg_len));
            }
        }
        let mut out: Vec<(usize, f64)> = scores.into_iter().filter(|(_, s)| *s > 0.0).map(|(d, s)| (d as usize, s)).collect();
        out.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        out
    }

    /// Query terms that occur nowhere in the corpus, and their share (0-1) of
    /// the query's IDF weight. A question about "Japan" or "bitcoin" against
    /// documents that never mention them is probably not answerable from them.
    pub fn unknown_terms(&self, query: &str) -> (Vec<String>, f64) {
        let mut terms: Vec<String> = tokenize(query);
        terms.sort();
        terms.dedup();
        let total: f64 = terms.iter().map(|t| self.idf(t)).sum();
        let unknown: Vec<String> = terms.into_iter().filter(|t| !self.postings.contains_key(t)).collect();
        let weight: f64 = unknown.iter().map(|t| self.idf(t)).sum();
        let share = if total > 0.0 { weight / total } else { 0.0 };
        (unknown, share)
    }

    /// Share (0-1) of the query's IDF weight whose terms occur in `doc`. Terms
    /// absent from the whole corpus count fully against the doc, so a query
    /// about something the documents never mention scores low.
    pub fn coverage(&self, query: &str, doc: usize) -> f64 {
        let terms: HashSet<String> = tokenize(query).into_iter().collect();
        let (mut have, mut total) = (0.0, 0.0);
        for term in &terms {
            let idf = self.idf(term);
            total += idf;
            let present = self
                .postings
                .get(term)
                .map_or(false, |p| p.binary_search_by_key(&(doc as u32), |&(d, _)| d).is_ok());
            if present {
                have += idf;
            }
        }
        if total == 0.0 {
            0.0
        } else {
            have / total
        }
    }
}

/// BM25 scores for `query` against every doc (no stored index). Returns
/// (doc index, score) for docs that share at least one term, best first.
#[cfg(test)]
pub fn rank<S: AsRef<str>>(query: &str, docs: &[S]) -> Vec<(usize, f64)> {
    Bm25Index::build(docs.iter().map(|d| term_counts(d.as_ref()))).search(query)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_matching_doc_first() {
        let docs = ["Annual leave is 20 days.", "The office opens at 9am.", ""];
        let r = rank("how many leave days", &docs);
        assert_eq!(r[0].0, 0);
        assert!(r.iter().all(|(i, _)| *i != 2));
    }

    #[test]
    fn plurals_match_and_coverage_penalises_unknown_terms() {
        let docs = ["Every employee is paid minimum wages.", "Trade unions register with seven members."];
        let idx = Bm25Index::build(docs.iter().map(|d| term_counts(d)));
        assert_eq!(idx.search("minimum wage for employees")[0].0, 0);
        assert!(idx.coverage("minimum wage", 0) > 0.99);
        assert!(idx.coverage("minimum wage in japan", 0) < 0.7);
        let (unknown, share) = idx.unknown_terms("minimum wage in Japan");
        assert_eq!(unknown, vec!["japan"]);
        assert!(share > 0.3 && share < 0.6);
        assert_eq!(tokenize("Crèche facility"), vec!["creche", "facility"]);
        assert_eq!(tokenize("members needed working"), vec!["member", "need", "work"]);
    }
}
