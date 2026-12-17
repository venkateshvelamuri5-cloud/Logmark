//! Flat-file corpus store. No database: each corpus is a folder of plain files
//! that can be copied, backed up, diffed or audited.
//!
//! <root>/<corpus>/
//!   manifest.json        documents, chunk count, embedding model, generation
//!   chunks.<gen>.jsonl   one chunk per line: text + source/page/sheet/heading
//!   terms.<gen>.jsonl    one line per chunk: BM25 term counts
//!   vectors.<gen>.f32    chunk embeddings, row i = line i, little-endian f32
//!   tables/<doc_id>.json spreadsheet tables of a document, for exact answers
//!
//! manifest.json is the commit point: it is written last via rename, and only
//! the first `chunk_count` rows of the data files are ever read, so a crash
//! mid-write never exposes half-written data. Removing a document writes a new
//! generation of the data files and then swaps the manifest.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::chunker::{self, Segment};
use crate::chunkers::ChunkMetadata;
use crate::embedder::VectorEmbedder;
use crate::loaders::{self, Section};
use crate::reranker::Reranker;
use crate::retrieval::bm25::{self, Bm25Index, TermCounts};
use crate::tables::{self, Table, TableAnswer};

const FORMAT_VERSION: u32 = 1;
const CANDIDATES: usize = 50;
const RERANK_CANDIDATES: usize = 30;
const RRF_K: f64 = 60.0;
const MMR_LAMBDA: f64 = 0.75;
const DUPLICATE_COSINE: f32 = 0.95;
const DEFAULT_CONTEXT_WORDS: usize = 1500;

/// Relevance-gate defaults, calibrated on the Labour Codes test set
/// (see logmark-core/eval). Override per query with `min_score`.
pub const RERANK_THRESHOLD: f64 = 0.65;
pub const HYBRID_THRESHOLD: f64 = 0.40;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DocumentInfo {
    pub doc_id: String,
    pub name: String,
    pub sha256: String,
    pub file_type: String,
    pub chunk_count: usize,
    pub indexed_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Manifest {
    pub format_version: u32,
    pub corpus: String,
    pub generation: u64,
    pub embedding_model: Option<String>,
    pub dim: usize,
    pub chunk_count: usize,
    pub documents: Vec<DocumentInfo>,
    pub updated_at: u64,
    /// Version of the BM25 tokenizer used for terms.<gen>.jsonl (absent in
    /// corpora built before term counts were stored).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terms_version: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ChunkRecord {
    pub doc_id: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_end: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    /// Bytes at the start of `text` repeated from the previous chunk.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub overlap: usize,
    pub text: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

impl ChunkRecord {
    /// What gets embedded and keyword-indexed: heading path + text.
    pub fn index_text(&self) -> String {
        match &self.heading {
            Some(h) => format!("{}\n{}", h, self.text),
            None => self.text.clone(),
        }
    }
}

#[derive(Serialize, Debug, Clone)]
pub struct SearchHit {
    pub rank: usize,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rerank_score: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vector_score: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyword_score: Option<f64>,
    pub doc_id: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_end: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    /// Row range [first, last] of the chunks merged into this hit.
    pub chunks: (usize, usize),
    pub words: usize,
    pub text: String,
}

#[derive(Serialize, Debug)]
pub struct SearchResult {
    /// "hybrid" (meaning + keywords) or "keyword" when embeddings are
    /// unavailable, with "+rerank" when the cross-encoder ran.
    pub mode: String,
    /// False when nothing in the corpus is relevant enough to answer from.
    pub found: bool,
    /// The gate's score for the best passage (reranker probability, or the
    /// hybrid cosine/keyword-coverage score) and the threshold it was held to.
    pub confidence: f64,
    pub threshold: f64,
    pub gate: String,
    /// Question words that occur nowhere in the corpus (they lower `confidence`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unknown_terms: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub hits: Vec<SearchHit>,
    /// Hits formatted as numbered, cited passages ready to paste into a prompt.
    pub context: String,
    /// Exact facts computed over every row of the corpus's spreadsheets for
    /// this question (counts, filters, averages); empty if none apply.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub computed: Vec<TableAnswer>,
}

#[derive(Serialize, Debug)]
pub struct IndexOutcome {
    pub status: String,
    pub document: DocumentInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaced: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SearchOptions {
    pub top_k: usize,
    /// Word budget for the returned passages including neighbour expansion.
    pub max_context_words: usize,
    /// Neighbouring chunks to merge on each side of a hit (budget permitting).
    pub expand: usize,
    /// Override for the relevance-gate threshold.
    pub min_score: Option<f64>,
    pub rerank: bool,
}

impl Default for SearchOptions {
    fn default() -> Self {
        SearchOptions { top_k: 5, max_context_words: DEFAULT_CONTEXT_WORDS, expand: 1, min_score: None, rerank: true }
    }
}

pub fn default_root() -> PathBuf {
    std::env::var("LOGMARK_CORPUS_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("corpora"))
}

pub fn validate_corpus_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("Invalid corpus name '{}': use 1-64 letters, digits, '-' or '_'", name))
    }
}

pub fn list_corpora(root: &Path) -> Vec<Manifest> {
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut out: Vec<Manifest> = entries
        .flatten()
        .filter_map(|e| read_manifest(&e.path()).ok().flatten())
        .collect();
    out.sort_by(|a, b| a.corpus.cmp(&b.corpus));
    out
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn read_manifest(dir: &Path) -> Result<Option<Manifest>, String> {
    let path = dir.join("manifest.json");
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;
    let m: Manifest = serde_json::from_str(&text).map_err(|e| format!("Corrupt manifest {}: {}", path.display(), e))?;
    if m.format_version > FORMAT_VERSION {
        return Err(format!("Corpus format v{} is newer than this engine supports (v{})", m.format_version, FORMAT_VERSION));
    }
    Ok(Some(m))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Cannot write {}: {}", tmp.display(), e))?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("Cannot replace {}: {}", path.display(), e))
}

/// The first `count` lines of a JSONL file.
fn read_jsonl<T: serde::de::DeserializeOwned>(path: &Path, count: usize) -> Result<Vec<T>, String> {
    let f = File::open(path).map_err(|e| format!("Cannot open {}: {}", path.display(), e))?;
    let mut out = Vec::with_capacity(count);
    for line in BufReader::new(f).lines().take(count) {
        let line = line.map_err(|e| e.to_string())?;
        out.push(serde_json::from_str(&line).map_err(|e| format!("Corrupt line in {}: {}", path.display(), e))?);
    }
    Ok(out)
}

/// Truncates a JSONL file to its first `count` lines.
fn truncate_jsonl(path: &Path, count: usize) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut keep = 0u64;
    let f = File::open(path).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(f);
    let mut buf = Vec::new();
    for _ in 0..count {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        keep += n as u64;
    }
    OpenOptions::new().write(true).open(path).and_then(|f| f.set_len(keep)).map_err(|e| e.to_string())
}

fn to_jsonl<T: Serialize>(rows: &[T]) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    for r in rows {
        serde_json::to_writer(&mut buf, r).map_err(|e| e.to_string())?;
        buf.push(b'\n');
    }
    Ok(buf)
}

fn append(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    f.write_all(bytes).and_then(|_| f.sync_all()).map_err(|e| e.to_string())
}

/// Cross-process lock so two indexing runs can't interleave writes.
struct DirLock(PathBuf);

impl DirLock {
    fn acquire(dir: &Path) -> Result<Self, String> {
        let path = dir.join(".lock");
        let deadline = SystemTime::now() + Duration::from_secs(60);
        loop {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut f) => {
                    let _ = write!(f, "{}", std::process::id());
                    return Ok(DirLock(path));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let stale = fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map_or(false, |age| age > Duration::from_secs(600));
                    if stale {
                        let _ = fs::remove_file(&path);
                        continue;
                    }
                    if SystemTime::now() > deadline {
                        return Err(format!("Corpus is busy (lock held: {})", path.display()));
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => return Err(format!("Cannot lock corpus: {}", e)),
            }
        }
    }
}

impl Drop for DirLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub struct Corpus {
    dir: PathBuf,
    pub manifest: Manifest,
}

impl Corpus {
    /// Opens a corpus, creating an empty one if it does not exist.
    pub fn open(root: &Path, name: &str) -> Result<Self, String> {
        validate_corpus_name(name)?;
        let dir = root.join(name);
        fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {}", dir.display(), e))?;
        let manifest = read_manifest(&dir)?.unwrap_or_else(|| Manifest {
            format_version: FORMAT_VERSION,
            corpus: name.to_string(),
            generation: 0,
            embedding_model: None,
            dim: 0,
            chunk_count: 0,
            documents: Vec::new(),
            updated_at: now(),
            terms_version: Some(bm25::TOKENIZER_VERSION),
        });
        Ok(Corpus { dir, manifest })
    }

    /// Opens an existing corpus; errors if it was never created.
    pub fn open_existing(root: &Path, name: &str) -> Result<Self, String> {
        validate_corpus_name(name)?;
        let dir = root.join(name);
        match read_manifest(&dir)? {
            Some(manifest) => Ok(Corpus { dir, manifest }),
            None => Err(format!("Corpus '{}' not found in {}", name, root.display())),
        }
    }

    pub fn delete(root: &Path, name: &str) -> Result<(), String> {
        validate_corpus_name(name)?;
        let dir = root.join(name);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("Cannot delete {}: {}", dir.display(), e))?;
        }
        Ok(())
    }

    fn chunks_path(&self, gen: u64) -> PathBuf {
        self.dir.join(format!("chunks.{}.jsonl", gen))
    }

    fn terms_path(&self, gen: u64) -> PathBuf {
        self.dir.join(format!("terms.{}.jsonl", gen))
    }

    fn vectors_path(&self, gen: u64) -> PathBuf {
        self.dir.join(format!("vectors.{}.f32", gen))
    }

    fn tables_path(&self, doc_id: &str) -> PathBuf {
        self.dir.join("tables").join(format!("{}.json", doc_id))
    }

    fn write_tables(&self, doc_id: &str, tables: &[Table]) -> Result<(), String> {
        if tables.is_empty() {
            return Ok(());
        }
        let path = self.tables_path(doc_id);
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        write_atomic(&path, &serde_json::to_vec(tables).map_err(|e| e.to_string())?)
    }

    /// Tables of the committed documents.
    fn read_tables(&self) -> Vec<Table> {
        self.manifest
            .documents
            .iter()
            .filter_map(|d| fs::read(self.tables_path(&d.doc_id)).ok())
            .filter_map(|b| serde_json::from_slice::<Vec<Table>>(&b).ok())
            .flatten()
            .collect()
    }

    fn terms_current(&self) -> bool {
        self.manifest.terms_version == Some(bm25::TOKENIZER_VERSION)
    }

    fn reload(&mut self) -> Result<(), String> {
        if let Some(m) = read_manifest(&self.dir)? {
            self.manifest = m;
        }
        Ok(())
    }

    fn commit(&mut self) -> Result<(), String> {
        self.manifest.updated_at = now();
        self.manifest.chunk_count = self.manifest.documents.iter().map(|d| d.chunk_count).sum();
        let json = serde_json::to_vec_pretty(&self.manifest).map_err(|e| e.to_string())?;
        write_atomic(&self.dir.join("manifest.json"), &json)?;
        self.cleanup_old_generations();
        Ok(())
    }

    fn cleanup_old_generations(&self) {
        let gen = self.manifest.generation;
        let keep = [format!("chunks.{}.jsonl", gen), format!("terms.{}.jsonl", gen), format!("vectors.{}.f32", gen)];
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                let is_data = (name.starts_with("chunks.") && name.ends_with(".jsonl"))
                    || (name.starts_with("terms.") && name.ends_with(".jsonl"))
                    || (name.starts_with("vectors.") && name.ends_with(".f32"));
                if is_data && !keep.contains(&name) {
                    // May fail on Windows while another process has it mapped; retried next commit.
                    let _ = fs::remove_file(e.path());
                }
            }
        }
    }

    /// The committed chunks, in row order.
    pub fn read_chunks(&self) -> Result<Vec<ChunkRecord>, String> {
        let count = self.manifest.chunk_count;
        if count == 0 {
            return Ok(Vec::new());
        }
        let out: Vec<ChunkRecord> = read_jsonl(&self.chunks_path(self.manifest.generation), count)?;
        if out.len() != count {
            return Err(format!("Corpus '{}' is damaged: expected {} chunks, found {}", self.manifest.corpus, count, out.len()));
        }
        Ok(out)
    }

    /// Stored BM25 term counts, or None if they are missing/outdated.
    fn read_terms(&self) -> Option<Vec<TermCounts>> {
        let count = self.manifest.chunk_count;
        if !self.terms_current() {
            return None;
        }
        let terms: Vec<TermCounts> = read_jsonl(&self.terms_path(self.manifest.generation), count).ok()?;
        (terms.len() == count).then_some(terms)
    }

    /// The committed vectors as one flat row-major array.
    fn read_vectors(&self) -> Result<Vec<f32>, String> {
        let (count, dim) = (self.manifest.chunk_count, self.manifest.dim);
        if count == 0 || dim == 0 {
            return Ok(Vec::new());
        }
        let path = self.vectors_path(self.manifest.generation);
        let f = File::open(&path).map_err(|e| format!("Cannot open {}: {}", path.display(), e))?;
        let need = count * dim * 4;
        let map = unsafe { memmap2::Mmap::map(&f) }.map_err(|e| e.to_string())?;
        if map.len() < need {
            return Err(format!("Corpus '{}' is damaged: vector file too short", self.manifest.corpus));
        }
        Ok(map[..need].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect())
    }

    /// Truncates data files to the committed length so appends start clean
    /// after an interrupted run.
    fn truncate_to_committed(&self) -> Result<(), String> {
        let gen = self.manifest.generation;
        let vec_len = (self.manifest.chunk_count * self.manifest.dim * 4) as u64;
        let vpath = self.vectors_path(gen);
        if vpath.exists() {
            OpenOptions::new().write(true).open(&vpath).and_then(|f| f.set_len(vec_len)).map_err(|e| e.to_string())?;
        }
        truncate_jsonl(&self.chunks_path(gen), self.manifest.chunk_count)?;
        truncate_jsonl(&self.terms_path(gen), self.manifest.chunk_count)?;
        Ok(())
    }

    /// Writes terms.<gen>.jsonl for the committed chunks if it is missing or
    /// was built by an older tokenizer.
    fn ensure_terms(&mut self) -> Result<(), String> {
        if self.terms_current() && self.read_terms().is_some() {
            return Ok(());
        }
        let chunks = self.read_chunks()?;
        let terms: Vec<TermCounts> = chunks.iter().map(|c| bm25::term_counts(&c.index_text())).collect();
        write_atomic(&self.terms_path(self.manifest.generation), &to_jsonl(&terms)?)?;
        self.manifest.terms_version = Some(bm25::TOKENIZER_VERSION);
        Ok(())
    }

    /// Reads, chunks, embeds and appends one file. A file with identical
    /// content is skipped; a file with the same name but new content replaces
    /// the old version.
    pub fn index_file(
        &mut self,
        path: &Path,
        display_name: Option<&str>,
        ext_hint: Option<&str>,
        strategy: &str,
        words_per_chunk: usize,
        embedder: &mut VectorEmbedder,
    ) -> Result<IndexOutcome, String> {
        let bytes = fs::read(path).map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        let name = display_name
            .map(|s| s.to_string())
            .unwrap_or_else(|| path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default());
        let file_type = loaders::detect_ext(path, ext_hint);
        let (records, tables) = extract_file(path, &name, ext_hint, &sha256[..16], strategy, words_per_chunk)?;
        self.add_document(name, sha256, file_type, records, tables, embedder)
    }

    /// Indexes chunks prepared elsewhere (a published knowledge base), with
    /// the same replace/skip rules as `index_file`.
    pub fn index_records(
        &mut self,
        name: &str,
        file_type: &str,
        chunks: Vec<ChunkRecord>,
        tables: Vec<Table>,
        embedder: &mut VectorEmbedder,
    ) -> Result<IndexOutcome, String> {
        let mut h = Sha256::new();
        for c in &chunks {
            h.update(c.text.as_bytes());
            h.update([0u8]);
        }
        h.update(serde_json::to_vec(&tables).map_err(|e| e.to_string())?);
        let sha256 = format!("{:x}", h.finalize());
        let doc_id = sha256[..16].to_string();
        let records = chunks
            .into_iter()
            .map(|mut c| {
                c.doc_id = doc_id.clone();
                c.source = name.to_string();
                c
            })
            .collect();
        self.add_document(name.to_string(), sha256, file_type.to_string(), records, tables, embedder)
    }

    fn add_document(
        &mut self,
        name: String,
        sha256: String,
        file_type: String,
        records: Vec<ChunkRecord>,
        tables: Vec<Table>,
        embedder: &mut VectorEmbedder,
    ) -> Result<IndexOutcome, String> {
        let _lock = DirLock::acquire(&self.dir)?;
        self.reload()?;

        if let Some(existing) = self.manifest.documents.iter().find(|d| d.sha256 == sha256) {
            return Ok(IndexOutcome { status: "unchanged".into(), document: existing.clone(), replaced: None });
        }
        if let (Some(model), true) = (&self.manifest.embedding_model, self.manifest.chunk_count > 0) {
            if model != &embedder.model_id {
                return Err(format!(
                    "Corpus '{}' was built with embedding model {} but the engine now uses {}. Rebuild the corpus.",
                    self.manifest.corpus, model, embedder.model_id
                ));
            }
        }

        let doc_id = sha256[..16].to_string();
        if records.is_empty() {
            return Err(format!("No text could be extracted from '{}'", name));
        }
        let index_texts: Vec<String> = records.iter().map(|r| r.index_text()).collect();
        let texts: Vec<&str> = index_texts.iter().map(|s| s.as_str()).collect();
        let vectors = embedder.embed_batch(&texts)?;
        let dim = vectors.first().map(|v| v.len()).unwrap_or(0);
        if self.manifest.chunk_count > 0 && dim != self.manifest.dim {
            return Err(format!("Embedding size changed ({} vs {}). Rebuild the corpus.", dim, self.manifest.dim));
        }

        let replaced = self.manifest.documents.iter().find(|d| d.name == name).map(|d| d.doc_id.clone());
        if let Some(old) = &replaced {
            self.rewrite_without(old)?;
        }
        if self.manifest.chunk_count > 0 {
            self.ensure_terms()?;
        }

        self.truncate_to_committed()?;
        let gen = self.manifest.generation;
        let terms: Vec<TermCounts> = index_texts.iter().map(|t| bm25::term_counts(t)).collect();
        let vbuf: Vec<u8> = vectors.iter().flatten().flat_map(|v| v.to_le_bytes()).collect();
        append(&self.chunks_path(gen), &to_jsonl(&records)?)?;
        append(&self.terms_path(gen), &to_jsonl(&terms)?)?;
        append(&self.vectors_path(gen), &vbuf)?;

        self.write_tables(&doc_id, &tables)?;
        let doc = DocumentInfo { doc_id, name, sha256, file_type, chunk_count: records.len(), indexed_at: now() };
        self.manifest.dim = dim;
        self.manifest.embedding_model = Some(embedder.model_id.clone());
        self.manifest.terms_version = Some(bm25::TOKENIZER_VERSION);
        self.manifest.documents.push(doc.clone());
        self.commit()?;
        Ok(IndexOutcome { status: if replaced.is_some() { "replaced".into() } else { "indexed".into() }, document: doc, replaced })
    }

    /// Removes a document by id or by name.
    pub fn remove_document(&mut self, id_or_name: &str) -> Result<DocumentInfo, String> {
        let _lock = DirLock::acquire(&self.dir)?;
        self.reload()?;
        let doc = self
            .manifest
            .documents
            .iter()
            .find(|d| d.doc_id == id_or_name || d.name == id_or_name)
            .cloned()
            .ok_or_else(|| format!("No document '{}' in corpus '{}'", id_or_name, self.manifest.corpus))?;
        self.rewrite_without(&doc.doc_id)?;
        self.commit()?;
        Ok(doc)
    }

    /// Writes a new generation without `doc_id`'s chunks and updates the
    /// in-memory manifest (the caller commits).
    fn rewrite_without(&mut self, doc_id: &str) -> Result<(), String> {
        let chunks = self.read_chunks()?;
        let vectors = self.read_vectors()?;
        let terms = self.read_terms();
        let dim = self.manifest.dim;
        let new_gen = self.manifest.generation + 1;

        let mut kept_chunks = Vec::new();
        let mut kept_terms = Vec::new();
        let mut vbuf = Vec::new();
        for (i, c) in chunks.iter().enumerate() {
            if c.doc_id == doc_id {
                continue;
            }
            kept_chunks.push(c.clone());
            kept_terms.push(match &terms {
                Some(t) => t[i].clone(),
                None => bm25::term_counts(&c.index_text()),
            });
            if dim > 0 {
                vbuf.extend(vectors[i * dim..(i + 1) * dim].iter().flat_map(|v| v.to_le_bytes()));
            }
        }
        write_atomic(&self.chunks_path(new_gen), &to_jsonl(&kept_chunks)?)?;
        write_atomic(&self.terms_path(new_gen), &to_jsonl(&kept_terms)?)?;
        write_atomic(&self.vectors_path(new_gen), &vbuf)?;
        let _ = fs::remove_file(self.tables_path(doc_id));
        self.manifest.generation = new_gen;
        self.manifest.terms_version = Some(bm25::TOKENIZER_VERSION);
        self.manifest.documents.retain(|d| d.doc_id != doc_id);
        self.manifest.chunk_count = self.manifest.documents.iter().map(|d| d.chunk_count).sum();
        Ok(())
    }

    /// Loads everything a query needs into memory (chunks, vectors, BM25
    /// index). The server caches this per corpus until the manifest changes.
    pub fn load(&self) -> Result<LoadedCorpus, String> {
        let chunks = self.read_chunks()?;
        let vectors = self.read_vectors()?;
        let bm25 = match self.read_terms() {
            Some(t) => Bm25Index::build(t),
            None => Bm25Index::build(chunks.iter().map(|c| bm25::term_counts(&c.index_text()))),
        };
        Ok(LoadedCorpus { manifest: self.manifest.clone(), chunks, vectors, bm25, tables: self.read_tables() })
    }

    /// One-off search (CLI). The server uses a cached `LoadedCorpus` instead.
    pub fn search(
        &self,
        query: &str,
        opts: &SearchOptions,
        embedder: Option<&mut VectorEmbedder>,
        reranker: Option<&mut Reranker>,
    ) -> Result<SearchResult, String> {
        self.load()?.search(query, opts, embedder, reranker)
    }
}

pub struct LoadedCorpus {
    pub manifest: Manifest,
    chunks: Vec<ChunkRecord>,
    vectors: Vec<f32>,
    bm25: Bm25Index,
    tables: Vec<Table>,
}

struct Candidate {
    row: usize,
    fused: f64,
    vector: Option<f32>,
    keyword: Option<f64>,
    rerank: Option<f32>,
}

impl LoadedCorpus {
    fn vector(&self, row: usize) -> Option<&[f32]> {
        let dim = self.manifest.dim;
        (dim > 0 && self.vectors.len() >= (row + 1) * dim).then(|| &self.vectors[row * dim..(row + 1) * dim])
    }

    fn cosine(&self, a: usize, b: usize) -> f32 {
        match (self.vector(a), self.vector(b)) {
            (Some(x), Some(y)) => x.iter().zip(y).map(|(p, q)| p * q).sum(),
            _ => 0.0,
        }
    }

    fn words(&self, row: usize) -> usize {
        let c = &self.chunks[row];
        c.text[c.overlap.min(c.text.len())..].split_whitespace().count()
    }

    /// Hybrid search:
    /// 1. vector cosine top-50 + BM25 top-50, merged with reciprocal rank fusion;
    /// 2. cross-encoder rerank of the top 30 (if a reranker is installed);
    /// 3. relevance gate (`found`);
    /// 4. MMR selection with near-duplicate removal;
    /// 5. neighbour expansion (small-to-big) within the word budget.
    pub fn search(
        &self,
        query: &str,
        opts: &SearchOptions,
        embedder: Option<&mut VectorEmbedder>,
        reranker: Option<&mut Reranker>,
    ) -> Result<SearchResult, String> {
        let top_k = opts.top_k.clamp(1, 50);
        let mut warning = None;

        // 1. Retrieve.
        let mut vector_ranked: Vec<(usize, f32)> = Vec::new();
        let mut qvec: Option<Vec<f32>> = None;
        match embedder {
            Some(emb) if self.manifest.embedding_model.as_deref() == Some(emb.model_id.as_str()) && self.manifest.dim > 0 => {
                let q = emb.embed_text(query)?;
                if q.len() == self.manifest.dim {
                    vector_ranked = self
                        .vectors
                        .chunks_exact(self.manifest.dim)
                        .map(|row| row.iter().zip(&q).map(|(a, b)| a * b).sum::<f32>())
                        .enumerate()
                        .collect();
                    vector_ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
                    vector_ranked.truncate(CANDIDATES);
                    qvec = Some(q);
                }
            }
            Some(_) if !self.chunks.is_empty() => {
                warning = Some("Corpus was embedded with a different model; using keyword search only. Rebuild the corpus.".into());
            }
            None if !self.chunks.is_empty() => {
                warning = Some("Embedding model unavailable; using keyword search only.".into());
            }
            _ => {}
        }
        let mut keyword_ranked = self.bm25.search(query);
        keyword_ranked.truncate(CANDIDATES);

        let mut fused: HashMap<usize, Candidate> = HashMap::new();
        for (rank, (i, s)) in vector_ranked.iter().enumerate() {
            let c = fused.entry(*i).or_insert(Candidate { row: *i, fused: 0.0, vector: None, keyword: None, rerank: None });
            c.fused += 1.0 / (RRF_K + rank as f64 + 1.0);
            c.vector = Some(*s);
        }
        for (rank, (i, s)) in keyword_ranked.iter().enumerate() {
            let c = fused.entry(*i).or_insert(Candidate { row: *i, fused: 0.0, vector: None, keyword: None, rerank: None });
            c.fused += 1.0 / (RRF_K + rank as f64 + 1.0);
            c.keyword = Some(*s);
        }
        let mut cands: Vec<Candidate> = fused.into_values().collect();
        // Keyword-only candidates still get their true cosine for the gate.
        if let Some(q) = &qvec {
            for c in cands.iter_mut().filter(|c| c.vector.is_none()) {
                c.vector = self.vector(c.row).map(|v| v.iter().zip(q).map(|(a, b)| a * b).sum());
            }
        }
        cands.sort_by(|a, b| b.fused.total_cmp(&a.fused).then(a.row.cmp(&b.row)));

        // 2. Rerank.
        let mut reranked = false;
        if let (Some(rr), true) = (reranker, opts.rerank) {
            cands.truncate(RERANK_CANDIDATES);
            let texts: Vec<String> = cands.iter().map(|c| self.chunks[c.row].index_text()).collect();
            let refs: Vec<&str> = texts.iter().map(|s| s.as_str()).collect();
            if !refs.is_empty() {
                let scores = rr.score(query, &refs)?;
                for (c, s) in cands.iter_mut().zip(scores) {
                    c.rerank = Some(s);
                }
                cands.sort_by(|a, b| b.rerank.unwrap_or(0.0).total_cmp(&a.rerank.unwrap_or(0.0)).then(b.fused.total_cmp(&a.fused)));
                reranked = true;
            }
        }

        // 3. Relevance gate.
        // The best passage's score, discounted by the share of the question's
        // keywords that appear nowhere in the corpus.
        let (unknown_terms, unknown_share) = self.bm25.unknown_terms(query);
        let (gate, best, threshold) = if reranked {
            let best = cands.first().and_then(|c| c.rerank).unwrap_or(0.0) as f64;
            ("reranker", best, opts.min_score.unwrap_or(RERANK_THRESHOLD))
        } else {
            let best = cands
                .iter()
                .take(5)
                .map(|c| hybrid_confidence(c.vector, self.bm25.coverage(query, c.row)))
                .fold(0.0, f64::max);
            ("hybrid", best, opts.min_score.unwrap_or(HYBRID_THRESHOLD))
        };
        let confidence = gate_score(best, unknown_share);
        let found = !cands.is_empty() && confidence >= threshold;

        // 4. MMR selection with near-duplicate removal.
        let rel = |c: &Candidate, best: f64| -> f64 {
            match c.rerank {
                Some(r) => r as f64,
                None => if best > 0.0 { c.fused / best } else { 0.0 },
            }
        };
        let best_fused = cands.iter().map(|c| c.fused).fold(0.0, f64::max);
        let mut pool: Vec<&Candidate> = cands.iter().collect();
        let mut selected: Vec<&Candidate> = Vec::new();
        while selected.len() < top_k && !pool.is_empty() {
            let mut best_i = None;
            let mut best_score = f64::MIN;
            for (i, c) in pool.iter().enumerate() {
                let max_sim = selected.iter().map(|s| self.cosine(s.row, c.row)).fold(0.0f32, f32::max);
                if max_sim > DUPLICATE_COSINE {
                    continue;
                }
                let score = MMR_LAMBDA * rel(c, best_fused) - (1.0 - MMR_LAMBDA) * max_sim as f64;
                if score > best_score {
                    best_score = score;
                    best_i = Some(i);
                }
            }
            let Some(i) = best_i else { break };
            selected.push(pool.remove(i));
        }

        // 5. Budget and neighbour expansion.
        let budget = opts.max_context_words.max(50);
        let mut ranges: Vec<(usize, usize, &Candidate)> = Vec::new();
        let mut used = 0;
        for c in &selected {
            let w = self.words(c.row);
            if used + w > budget && !ranges.is_empty() {
                continue; // drop whole passages that don't fit, never cut one
            }
            used += w;
            ranges.push((c.row, c.row, c));
        }
        for step in 1..=opts.expand {
            for r in ranges.iter_mut() {
                let doc = &self.chunks[r.2.row].doc_id;
                let before = r.2.row.checked_sub(step);
                if let Some(b) = before {
                    if b + 1 == r.0 && &self.chunks[b].doc_id == doc {
                        let w = self.words(b);
                        if used + w <= budget {
                            used += w;
                            r.0 = b;
                        }
                    }
                }
                let after = r.2.row + step;
                if after == r.1 + 1 && after < self.chunks.len() && &self.chunks[after].doc_id == doc {
                    let w = self.words(after);
                    if used + w <= budget {
                        used += w;
                        r.1 = after;
                    }
                }
            }
        }
        // Merge ranges that touch or overlap (same document), keeping the best rank.
        let mut merged: Vec<(usize, usize, &Candidate)> = Vec::new();
        for r in ranges {
            if let Some(m) = merged.iter_mut().find(|m| {
                self.chunks[m.0].doc_id == self.chunks[r.0].doc_id && r.0 <= m.1 + 1 && m.0 <= r.1 + 1
            }) {
                m.0 = m.0.min(r.0);
                m.1 = m.1.max(r.1);
            } else {
                merged.push(r);
            }
        }

        let hits: Vec<SearchHit> = merged
            .into_iter()
            .enumerate()
            .map(|(rank, (a, b, c))| {
                let mut text = self.chunks[a].text.clone();
                for row in a + 1..=b {
                    let ch = &self.chunks[row];
                    text.push('\n');
                    text.push_str(ch.text[ch.overlap.min(ch.text.len())..].trim_start());
                }
                let first = &self.chunks[a];
                let page_end = (a..=b).filter_map(|r| self.chunks[r].page_end.or(self.chunks[r].page)).max();
                let hit_chunk = &self.chunks[c.row];
                SearchHit {
                    rank: rank + 1,
                    score: c.rerank.map(|r| r as f64).unwrap_or(c.fused),
                    rerank_score: c.rerank,
                    vector_score: c.vector,
                    keyword_score: c.keyword,
                    doc_id: first.doc_id.clone(),
                    source: first.source.clone(),
                    page: first.page,
                    page_end: page_end.filter(|e| Some(*e) != first.page),
                    sheet: first.sheet.clone(),
                    heading: hit_chunk.heading.clone().or_else(|| first.heading.clone()),
                    chunks: (a, b),
                    words: text.split_whitespace().count(),
                    text,
                }
            })
            .collect();

        let context = format_context(&hits);
        let mode = format!(
            "{}{}",
            if vector_ranked.is_empty() { "keyword" } else { "hybrid" },
            if reranked { "+rerank" } else { "" }
        );
        let computed = tables::answer(query, &self.tables);
        Ok(SearchResult { mode, found, confidence, threshold, gate: gate.into(), unknown_terms, warning, hits, context, computed })
    }

}

/// Gate score without a reranker: half meaning similarity, half the share of
/// the query's (IDF-weighted) keywords the passage contains.
pub fn hybrid_confidence(cosine: Option<f32>, coverage: f64) -> f64 {
    match cosine {
        Some(c) => 0.5 * c.max(0.0) as f64 + 0.5 * coverage,
        None => 0.6 * coverage,
    }
}

/// Gate score: the best passage's relevance, scaled down by the share of the
/// question's keyword weight that the corpus never mentions.
pub fn gate_score(best: f64, unknown_share: f64) -> f64 {
    best * (1.0 - unknown_share.clamp(0.0, 1.0))
}

pub fn cite(h: &SearchHit) -> String {
    let mut cite = h.source.clone();
    match (h.page, h.page_end) {
        (Some(p), Some(e)) => cite.push_str(&format!(", pages {}\u{2013}{}", p, e)),
        (Some(p), None) => cite.push_str(&format!(", page {}", p)),
        _ => {}
    }
    if let Some(s) = &h.sheet {
        cite.push_str(&format!(", sheet {}", s));
    }
    if let Some(head) = &h.heading {
        cite.push_str(&format!(" \u{00b7} {}", head));
    }
    cite
}

pub fn format_context(hits: &[SearchHit]) -> String {
    hits.iter()
        .map(|h| format!("[{}] ({})\n{}", h.rank, cite(h), h.text))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Text chunks (with page/sheet/heading) and tables of one file, without
/// indexing it. `doc_id` is stamped on the chunks.
pub fn extract_file(
    path: &Path,
    name: &str,
    ext_hint: Option<&str>,
    doc_id: &str,
    strategy: &str,
    words_per_chunk: usize,
) -> Result<(Vec<ChunkRecord>, Vec<Table>), String> {
    let sections = loaders::load_file(path, ext_hint)?;
    let tables = loaders::load_tables(path, ext_hint, name)?;
    Ok((chunk_sections(&sections, doc_id, name, strategy, words_per_chunk), tables))
}

fn chunk_sections(sections: &[Section], doc_id: &str, name: &str, strategy: &str, words: usize) -> Vec<ChunkRecord> {
    let record = |text: &str, page: Option<u32>, page_end: Option<u32>, sheet: Option<String>, heading: Option<String>, overlap: usize| ChunkRecord {
        doc_id: doc_id.to_string(),
        source: name.to_string(),
        page,
        page_end: page_end.filter(|e| Some(*e) != page),
        sheet,
        heading,
        overlap,
        text: text.to_string(),
    };
    let mut out = Vec::new();
    if matches!(strategy, "semantic" | "semantic_boundary") {
        // Pages flow into one another; sheets are chunked separately, row by row.
        let flowing: Vec<Segment> = sections
            .iter()
            .filter(|s| s.sheet.is_none())
            .map(|s| Segment { text: &s.text, page: s.page })
            .collect();
        for c in chunker::semantic_chunks(&flowing, words, true) {
            if !c.text.trim().is_empty() {
                out.push(record(&c.text, c.page_start, c.page_end, None, c.heading, c.overlap));
            }
        }
        for s in sections.iter().filter(|s| s.sheet.is_some()) {
            let seg = [Segment { text: &s.text, page: None }];
            for c in chunker::semantic_chunks(&seg, words, false) {
                let heading = Some(match c.heading {
                    Some(h) => format!("Sheet {} > {}", s.sheet.as_deref().unwrap_or(""), h),
                    None => format!("Sheet {}", s.sheet.as_deref().unwrap_or("")),
                });
                out.push(record(&c.text, None, None, s.sheet.clone(), heading, c.overlap));
            }
        }
        return out;
    }
    for s in sections {
        let meta = ChunkMetadata { source_file: Some(name.to_string()), page: s.page, sheet: s.sheet.clone(), ..Default::default() };
        for c in chunker::chunk_text(&s.text, strategy, words, meta).chunks {
            let text = c.text.trim();
            if !text.is_empty() {
                out.push(record(text, s.page, None, s.sheet.clone(), None, 0));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_scores() {
        // Strong meaning match with all keywords present passes.
        assert!(hybrid_confidence(Some(0.62), 1.0) >= HYBRID_THRESHOLD);
        // A weakly related passage missing the query's rare terms fails.
        assert!(hybrid_confidence(Some(0.35), 0.4) < HYBRID_THRESHOLD);
        // Keyword-only (no embeddings) needs full coverage to pass.
        assert!(hybrid_confidence(None, 0.5) < HYBRID_THRESHOLD);
        // Reranker: relevant passage passes; a maternity passage for a question
        // about Japan (a word the corpus never uses) is held back.
        assert!(gate_score(0.87, 0.0) >= RERANK_THRESHOLD);
        assert!(gate_score(0.68, 0.28) < RERANK_THRESHOLD);
        assert_eq!(gate_score(0.9, 1.0), 0.0);
    }

    #[test]
    fn citation_format() {
        let hit = SearchHit {
            rank: 1,
            score: 0.9,
            rerank_score: None,
            vector_score: None,
            keyword_score: None,
            doc_id: "d".into(),
            source: "codes.pdf".into(),
            page: Some(14),
            page_end: Some(15),
            sheet: None,
            heading: Some("CHAPTER II MINIMUM WAGES > Section 5".into()),
            chunks: (3, 4),
            words: 4,
            text: "No employer shall pay".into(),
        };
        assert_eq!(format_context(&[hit]), "[1] (codes.pdf, pages 14\u{2013}15 \u{00b7} CHAPTER II MINIMUM WAGES > Section 5)\nNo employer shall pay");
    }
}
