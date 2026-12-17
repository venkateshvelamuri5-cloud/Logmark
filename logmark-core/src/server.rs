//! Local HTTP API over the flat-file corpus store.
//!
//! Binds to 127.0.0.1 by default, only answers browsers on the app's own
//! origin, loads the embedding model once, and keeps each corpus separate.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::{
    extract::{DefaultBodyLimit, Json, Multipart, Query, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Router,
};
use serde::Deserialize;
use serde_json::json;
use tower_http::cors::CorsLayer;

use crate::embedder::VectorEmbedder;
use crate::loaders;
use crate::reranker::Reranker;
use crate::store::{self, ChunkRecord, Corpus, LoadedCorpus, SearchOptions};
use crate::tables::Table;

const DEFAULT_CORPUS: &str = "ephemeral";
const MAX_UPLOAD_BYTES: usize = 200 * 1024 * 1024;
const ALLOWED_ORIGINS: &[&str] = &["http://127.0.0.1:49152", "http://localhost:49152"];

/// A loaded corpus and the manifest stamp it was loaded at.
type CacheEntry = ((u64, usize, u64), Arc<LoadedCorpus>);

#[derive(Clone)]
struct AppState {
    root: PathBuf,
    embedder: Arc<Mutex<Option<VectorEmbedder>>>,
    embedder_error: Option<String>,
    reranker: Arc<Mutex<Option<Reranker>>>,
    cache: Arc<Mutex<HashMap<String, CacheEntry>>>,
}

impl AppState {
    /// The corpus as loaded in memory, reloaded only when its manifest changed.
    fn loaded(&self, name: &str) -> Result<Arc<LoadedCorpus>, String> {
        let c = Corpus::open_existing(&self.root, name)?;
        let stamp = (c.manifest.generation, c.manifest.chunk_count, c.manifest.updated_at);
        if let Some((s, l)) = self.cache.lock().map_err(|_| "Cache lock poisoned".to_string())?.get(name) {
            if *s == stamp {
                return Ok(l.clone());
            }
        }
        let loaded = Arc::new(c.load()?);
        self.cache.lock().map_err(|_| "Cache lock poisoned".to_string())?.insert(name.to_string(), (stamp, loaded.clone()));
        Ok(loaded)
    }

    fn forget(&self, name: &str) {
        if let Ok(mut c) = self.cache.lock() {
            c.remove(name);
        }
    }
}

pub async fn start_server(host: String, port: u16, root: PathBuf) {
    let (embedder, embedder_error) = match VectorEmbedder::new() {
        Ok(e) => (Some(e), None),
        Err(e) => {
            eprintln!("[logmark-core] Embedding model unavailable, search will be keyword-only: {}", e);
            (None, Some(e))
        }
    };
    let reranker = match Reranker::load() {
        Ok(Some(r)) => {
            println!("[logmark-core] Reranker loaded");
            Some(r)
        }
        Ok(None) => None,
        Err(e) => {
            eprintln!("[logmark-core] Reranker unavailable: {}", e);
            None
        }
    };
    let state = AppState {
        root,
        embedder: Arc::new(Mutex::new(embedder)),
        embedder_error,
        reranker: Arc::new(Mutex::new(reranker)),
        cache: Arc::new(Mutex::new(HashMap::new())),
    };

    let origins: Vec<HeaderValue> = ALLOWED_ORIGINS.iter().filter_map(|o| o.parse().ok()).collect();
    let cors = CorsLayer::new()
        .allow_origin(origins)
        .allow_methods([Method::GET, Method::POST, Method::DELETE])
        .allow_headers([header::CONTENT_TYPE]);

    let app = Router::new()
        .route("/api/health", get(health_handler))
        .route("/api/corpora", get(list_handler))
        .route("/api/ephemeral/upload", post(upload_handler))
        .route("/api/ephemeral/query", post(query_handler))
        .route("/api/ephemeral/clear", delete(clear_handler))
        .route("/api/ephemeral/document", delete(remove_doc_handler))
        .route("/api/extract", post(extract_handler))
        .route("/api/corpus/sync", post(sync_handler))
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES))
        .layer(cors)
        .with_state(state);

    let addr = format!("{}:{}", host, port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[logmark-core] Cannot bind {}: {}", addr, e);
            std::process::exit(1);
        }
    };
    println!("Server running on {}", addr);
    if let Err(e) = axum::serve(listener, app).await {
        eprintln!("[logmark-core] Server error: {}", e);
    }
}

fn error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "status": "error", "error": msg.into() }))).into_response()
}

fn corpus_name(raw: Option<String>) -> Result<String, Response> {
    let name = raw.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| DEFAULT_CORPUS.to_string());
    store::validate_corpus_name(&name).map_err(|e| error(StatusCode::BAD_REQUEST, e))?;
    Ok(name)
}

async fn health_handler(State(state): State<AppState>) -> Response {
    Json(json!({
        "status": "ok",
        "embeddings": state.embedder_error.is_none(),
        "embedder_error": state.embedder_error,
        "reranker": state.reranker.lock().map(|r| r.is_some()).unwrap_or(false),
    }))
    .into_response()
}

async fn list_handler(State(state): State<AppState>) -> Response {
    let root = state.root.clone();
    let corpora = tokio::task::spawn_blocking(move || store::list_corpora(&root)).await.unwrap_or_default();
    Json(json!({ "status": "success", "corpora": corpora })).into_response()
}

/// multipart fields: `corpus` (optional, default "ephemeral"), `strategy`
/// (optional), and one or more `file` parts.
async fn upload_handler(State(state): State<AppState>, mut multipart: Multipart) -> Response {
    let tmp = match tempfile::tempdir() {
        Ok(t) => t,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, format!("Cannot create temp dir: {}", e)),
    };
    let (corpus, strategy, files) = match read_upload(&mut multipart, tmp.path()).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if files.is_empty() {
        return error(StatusCode::BAD_REQUEST, "No file field in upload");
    }
    let corpus = match corpus_name(corpus) {
        Ok(c) => c,
        Err(r) => return r,
    };

    let result = tokio::task::spawn_blocking(move || {
        let _keep_tmp_alive = tmp;
        let mut guard = state.embedder.lock().map_err(|_| "Embedder lock poisoned".to_string())?;
        let embedder = guard
            .as_mut()
            .ok_or_else(|| format!("Embedding model unavailable: {}", state.embedder_error.clone().unwrap_or_default()))?;
        let mut c = Corpus::open(&state.root, &corpus)?;
        let mut results = Vec::new();
        for (path, name) in &files {
            match c.index_file(path, Some(name), None, &strategy, 150, embedder) {
                Ok(o) => results.push(serde_json::to_value(o).unwrap_or_default()),
                Err(e) => results.push(json!({ "status": "error", "file": name, "error": e })),
            }
        }
        Ok::<_, String>(json!({
            "status": "success",
            "corpus": corpus,
            "chunk_count": c.manifest.chunk_count,
            "documents": c.manifest.documents,
            "results": results,
        }))
    })
    .await;

    match result {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Reads multipart fields `corpus`, `strategy` and `file` parts, saving each
/// file under `dir` with a random name.
async fn read_upload(multipart: &mut Multipart, dir: &std::path::Path) -> Result<(Option<String>, String, Vec<(PathBuf, String)>), Response> {
    let mut corpus = None;
    let mut strategy = "semantic".to_string();
    let mut files: Vec<(PathBuf, String)> = Vec::new();

    loop {
        let field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => return Err(error(StatusCode::BAD_REQUEST, format!("Bad upload: {}", e))),
        };
        match field.name().unwrap_or_default() {
            "corpus" => corpus = field.text().await.ok(),
            "strategy" => {
                if let Ok(s) = field.text().await {
                    strategy = s;
                }
            }
            "file" => {
                // Only the base name is kept, and the file is written under a
                // random name, so "../" in a file name can't escape the temp dir.
                let original = field.file_name().unwrap_or("upload").replace('\\', "/");
                let original = original.rsplit('/').next().unwrap_or("upload").to_string();
                let ext = loaders::detect_ext(std::path::Path::new(&original), None);
                if !loaders::SUPPORTED.contains(&ext.as_str()) {
                    return Err(error(StatusCode::UNSUPPORTED_MEDIA_TYPE, format!("Unsupported file type: {}", original)));
                }
                let data = match field.bytes().await {
                    Ok(d) => d,
                    Err(e) => return Err(error(StatusCode::BAD_REQUEST, format!("Upload interrupted: {}", e))),
                };
                let path = dir.join(format!("{}.{}", uuid::Uuid::new_v4(), ext));
                if let Err(e) = std::fs::write(&path, &data) {
                    return Err(error(StatusCode::INTERNAL_SERVER_ERROR, format!("Cannot save upload: {}", e)));
                }
                files.push((path, original));
            }
            _ => {}
        }
    }
    Ok((corpus, strategy, files))
}

#[derive(Deserialize)]
struct QueryRequest {
    query: String,
    corpus: Option<String>,
    top_k: Option<usize>,
    /// Token budget for the returned passages (converted to words).
    max_context_tokens: Option<usize>,
    expand: Option<usize>,
    min_score: Option<f64>,
    rerank: Option<bool>,
}

async fn query_handler(State(state): State<AppState>, Json(payload): Json<QueryRequest>) -> Response {
    if payload.query.trim().is_empty() {
        return error(StatusCode::BAD_REQUEST, "Empty query");
    }
    let corpus = match corpus_name(payload.corpus) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let defaults = SearchOptions::default();
    let opts = SearchOptions {
        top_k: payload.top_k.unwrap_or(defaults.top_k),
        // ~1.35 tokens per English word.
        max_context_words: payload.max_context_tokens.map(|t| t * 100 / 135).unwrap_or(defaults.max_context_words),
        expand: payload.expand.unwrap_or(defaults.expand),
        min_score: payload.min_score,
        rerank: payload.rerank.unwrap_or(true),
    };
    let result = tokio::task::spawn_blocking(move || {
        let loaded = state.loaded(&corpus)?;
        let mut emb = state.embedder.lock().map_err(|_| "Embedder lock poisoned".to_string())?;
        let mut rr = state.reranker.lock().map_err(|_| "Reranker lock poisoned".to_string())?;
        loaded.search(&payload.query, &opts, emb.as_mut(), rr.as_mut())
    })
    .await;

    match result {
        Ok(Ok(r)) => {
            // `paragraphs` keeps the response shape older UI code reads.
            let paragraphs: Vec<&str> = r.hits.iter().map(|h| h.text.as_str()).collect();
            Json(json!({ "status": "success", "paragraphs": paragraphs, "result": r })).into_response()
        }
        Ok(Err(e)) if e.contains("not found") => error(StatusCode::NOT_FOUND, e),
        Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct CorpusParam {
    corpus: Option<String>,
    doc: Option<String>,
}

/// Deletes one corpus (default "ephemeral"), not every corpus.
async fn clear_handler(State(state): State<AppState>, Query(q): Query<CorpusParam>) -> Response {
    let corpus = match corpus_name(q.corpus) {
        Ok(c) => c,
        Err(r) => return r,
    };
    state.forget(&corpus);
    let root = state.root.clone();
    let name = corpus.clone();
    match tokio::task::spawn_blocking(move || Corpus::delete(&root, &name)).await {
        Ok(Ok(())) => Json(json!({ "status": "success", "deleted": corpus })).into_response(),
        Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn remove_doc_handler(State(state): State<AppState>, Query(q): Query<CorpusParam>) -> Response {
    let corpus = match corpus_name(q.corpus) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Some(doc) = q.doc.filter(|d| !d.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "Missing ?doc=<id or name>");
    };
    let result = tokio::task::spawn_blocking(move || {
        let mut c = Corpus::open_existing(&state.root, &corpus)?;
        c.remove_document(&doc)
    })
    .await;
    match result {
        Ok(Ok(d)) => Json(json!({ "status": "success", "removed": d })).into_response(),
        Ok(Err(e)) => error(StatusCode::NOT_FOUND, e),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Reads files without indexing them: chunks (with page/sheet/heading) and
/// spreadsheet tables, for clients that keep their own knowledge base (the
/// Developer Studio). multipart: `strategy` (optional) and `file` parts.
async fn extract_handler(mut multipart: Multipart) -> Response {
    let tmp = match tempfile::tempdir() {
        Ok(t) => t,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, format!("Cannot create temp dir: {}", e)),
    };
    let (_, strategy, files) = match read_upload(&mut multipart, tmp.path()).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if files.is_empty() {
        return error(StatusCode::BAD_REQUEST, "No file field in upload");
    }
    let result = tokio::task::spawn_blocking(move || {
        let _keep_tmp_alive = tmp;
        files
            .iter()
            .map(|(path, name)| {
                let file_type = loaders::detect_ext(path, None);
                match store::extract_file(path, name, None, "", &strategy, 150) {
                    Ok((chunks, tables)) if !chunks.is_empty() => json!({
                        "status": "success", "name": name, "file_type": file_type, "chunks": chunks, "tables": tables,
                    }),
                    Ok(_) => json!({ "status": "error", "name": name, "error": format!("No text could be extracted from '{}'", name) }),
                    Err(e) => json!({ "status": "error", "name": name, "error": e }),
                }
            })
            .collect::<Vec<_>>()
    })
    .await;
    match result {
        Ok(files) => Json(json!({ "status": "success", "files": files })).into_response(),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct SyncChunk {
    text: String,
    #[serde(default)]
    page: Option<u32>,
    #[serde(default)]
    page_end: Option<u32>,
    #[serde(default)]
    sheet: Option<String>,
    #[serde(default)]
    heading: Option<String>,
    #[serde(default)]
    overlap: usize,
}

#[derive(Deserialize)]
struct SyncDocument {
    name: String,
    #[serde(default)]
    file_type: Option<String>,
    chunks: Vec<SyncChunk>,
    #[serde(default)]
    tables: Vec<Table>,
}

#[derive(Deserialize)]
struct SyncRequest {
    corpus: String,
    /// Any string that changes when the knowledge base changes (e.g. the
    /// published version). An unchanged version is a no-op.
    version: String,
    documents: Vec<SyncDocument>,
}

/// Builds (or rebuilds) a corpus from a knowledge base's chunks and tables,
/// so published assistants are searched exactly like chat attachments.
async fn sync_handler(State(state): State<AppState>, Json(req): Json<SyncRequest>) -> Response {
    let corpus = match corpus_name(Some(req.corpus.clone())) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let marker = state.root.join(&corpus).join("source_version.txt");
    let current = std::fs::read_to_string(&marker).ok();
    if current.as_deref() == Some(req.version.as_str()) && Corpus::open_existing(&state.root, &corpus).is_ok() {
        return Json(json!({ "status": "success", "corpus": corpus, "unchanged": true })).into_response();
    }
    state.forget(&corpus);
    let result = tokio::task::spawn_blocking(move || {
        Corpus::delete(&state.root, &corpus)?;
        let mut guard = state.embedder.lock().map_err(|_| "Embedder lock poisoned".to_string())?;
        let embedder = guard
            .as_mut()
            .ok_or_else(|| format!("Embedding model unavailable: {}", state.embedder_error.clone().unwrap_or_default()))?;
        let mut c = Corpus::open(&state.root, &corpus)?;
        let mut errors = Vec::new();
        for d in req.documents {
            let chunks: Vec<ChunkRecord> = d
                .chunks
                .into_iter()
                .filter(|c| !c.text.trim().is_empty())
                .map(|c| ChunkRecord {
                    doc_id: String::new(),
                    source: String::new(),
                    page: c.page,
                    page_end: c.page_end,
                    sheet: c.sheet,
                    heading: c.heading,
                    overlap: c.overlap.min(c.text.len()),
                    text: c.text,
                })
                .collect();
            let file_type = d.file_type.unwrap_or_else(|| loaders::detect_ext(std::path::Path::new(&d.name), None));
            let tables = d.tables.into_iter().map(|t| Table { source: d.name.clone(), ..t }).collect();
            if let Err(e) = c.index_records(&d.name, &file_type, chunks, tables, embedder) {
                errors.push(json!({ "name": d.name, "error": e }));
            }
        }
        std::fs::write(&marker, &req.version).map_err(|e| e.to_string())?;
        Ok::<_, String>(json!({
            "status": "success", "corpus": corpus, "chunk_count": c.manifest.chunk_count,
            "documents": c.manifest.documents.len(), "errors": errors,
        }))
    })
    .await;
    match result {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}
