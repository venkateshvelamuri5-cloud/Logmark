use std::path::{Path, PathBuf};

use clap::{Parser, Subcommand};
use serde_json::json;

mod chunker;
mod chunkers;
mod embedder;
mod inference;
mod loaders;
mod reranker;
mod retrieval;
pub mod server;
mod store;
mod tables;

#[derive(Parser)]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Parse a CSV/TSV/Excel file into headers + rows (JSON).
    Ingest {
        #[arg(short, long)]
        path: String,
        #[arg(short, long)]
        format: Option<String>,
    },
    /// Print the text sections (with page/sheet) extracted from a file.
    Extract {
        #[arg(short, long)]
        path: String,
        #[arg(long)]
        format: Option<String>,
    },
    /// Embed one text and print its vector.
    Embed {
        #[arg(short, long)]
        text: Option<String>,
        #[arg(long)]
        text_file: Option<String>,
    },
    Infer {
        #[arg(short, long)]
        model: String,
        #[arg(short, long)]
        query: Option<String>,
        #[arg(long)]
        query_file: Option<String>,
        #[arg(short, long)]
        context: Option<String>,
        #[arg(long)]
        context_file: Option<String>,
    },
    /// Split text into chunks (JSON).
    Chunk {
        #[arg(short, long)]
        text: Option<String>,
        #[arg(short, long)]
        file: Option<String>,
        #[arg(short, long)]
        strategy: String,
    },
    /// Add files (or every supported file in a folder) to a corpus.
    Index {
        #[arg(short, long)]
        corpus: String,
        /// File or folder to index
        #[arg(short, long)]
        path: String,
        /// Display name to store instead of the file name (single file only)
        #[arg(long)]
        name: Option<String>,
        /// File type when the path has no useful extension (e.g. a temp file)
        #[arg(long)]
        format: Option<String>,
        #[arg(short, long, default_value = "semantic")]
        strategy: String,
        #[arg(short, long, default_value_t = 150)]
        words: usize,
        #[arg(long)]
        root: Option<String>,
    },
    /// Search a corpus and print cited passages.
    Search {
        #[arg(short, long)]
        corpus: String,
        #[arg(short, long)]
        query: Option<String>,
        #[arg(long)]
        query_file: Option<String>,
        #[arg(short = 'k', long, default_value_t = 5)]
        top_k: usize,
        /// Word budget for returned passages (neighbour expansion included)
        #[arg(long, default_value_t = 1500)]
        max_words: usize,
        /// Neighbouring chunks to merge on each side of a hit
        #[arg(long, default_value_t = 1)]
        expand: usize,
        /// Relevance threshold override (reranker probability or hybrid score)
        #[arg(long)]
        min_score: Option<f64>,
        /// Skip the cross-encoder reranker even if installed
        #[arg(long)]
        no_rerank: bool,
        #[arg(long)]
        root: Option<String>,
    },
    /// List corpora, or the documents in one corpus.
    List {
        #[arg(short, long)]
        corpus: Option<String>,
        #[arg(long)]
        root: Option<String>,
    },
    /// Remove a document (by id or name) from a corpus, or the whole corpus.
    Remove {
        #[arg(short, long)]
        corpus: String,
        #[arg(short, long)]
        doc: Option<String>,
        /// Delete the entire corpus folder
        #[arg(long)]
        all: bool,
        #[arg(long)]
        root: Option<String>,
    },
    /// Run the local HTTP API.
    Serve {
        #[arg(short, long, default_value = "8080")]
        port: u16,
        /// Bind address. Keep 127.0.0.1 unless this must be reached from another machine.
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long)]
        root: Option<String>,
    },
}

fn root_or_default(root: &Option<String>) -> PathBuf {
    root.as_ref().map(PathBuf::from).unwrap_or_else(store::default_root)
}

fn read_arg_or_file(value: &Option<String>, file: &Option<String>, what: &str) -> Result<String, String> {
    if let Some(f) = file {
        return std::fs::read_to_string(f).map_err(|e| format!("Cannot read {} file {}: {}", what, f, e));
    }
    value.clone().ok_or_else(|| format!("Provide --{0} or --{0}-file", what))
}

fn fail(msg: String) -> ! {
    println!("{}", json!({ "status": "error", "error": msg }));
    std::process::exit(1);
}

fn ok_or_fail<T>(r: Result<T, String>) -> T {
    r.unwrap_or_else(|e| fail(e))
}

fn main() {
    let cli = Cli::parse();

    match &cli.command {
        Commands::Ingest { path, format } => {
            let path = Path::new(path);
            let ext = format.clone().unwrap_or_else(|| loaders::detect_ext(path, None));
            let table = match ext.trim_start_matches('.').to_lowercase().as_str() {
                "xlsx" | "xlsm" | "xls" | "ods" => ok_or_fail(loaders::read_workbook(path)).into_iter().next().map(|(_, t)| t),
                "tsv" => Some(ok_or_fail(loaders::read_delimited(path, b'\t'))),
                "csv" => Some(ok_or_fail(loaders::read_delimited(path, b','))),
                // Other types have no rows; keep the old behaviour of an empty dataset.
                _ => None,
            };
            let (headers, dataset) = match table {
                Some(t) => {
                    let rows: Vec<serde_json::Value> = t
                        .rows
                        .iter()
                        .map(|row| {
                            let mut map = serde_json::Map::new();
                            for (i, h) in t.headers.iter().enumerate() {
                                let v = row.get(i).cloned().unwrap_or_default();
                                map.insert(h.clone(), serde_json::Value::String(v));
                            }
                            serde_json::Value::Object(map)
                        })
                        .collect();
                    (t.headers, rows)
                }
                None => (Vec::new(), Vec::new()),
            };
            println!("{}", json!({ "status": "success", "headers": headers, "dataset": dataset }));
        }
        Commands::Extract { path, format } => {
            let sections = ok_or_fail(loaders::load_file(Path::new(path), format.as_deref()));
            let out: Vec<serde_json::Value> = sections
                .iter()
                .map(|s| json!({ "page": s.page, "sheet": s.sheet, "text": s.text }))
                .collect();
            println!("{}", json!({ "status": "success", "sections": out }));
        }
        Commands::Infer { model, query, query_file, context, context_file } => {
            let q_str = read_arg_or_file(query, query_file, "query").unwrap_or_default();
            let ctx_str = read_arg_or_file(context, context_file, "context").unwrap_or_default();
            let engine = inference::LayerStreamingEngine::new(model);
            let result = engine.generate_response(&ctx_str, &q_str);
            println!("{}", json!({ "status": "success", "response": result }));
        }
        Commands::Chunk { text, file, strategy } => {
            let content = ok_or_fail(read_arg_or_file(text, file, "text"));
            let metadata = chunkers::ChunkMetadata { source_file: file.clone(), ..Default::default() };
            let result = chunker::chunk_text(&content, strategy, 150, metadata);
            println!("{}", serde_json::to_string(&result).unwrap_or_default());
        }
        Commands::Embed { text, text_file } => {
            let text = ok_or_fail(read_arg_or_file(text, text_file, "text"));
            let mut embedder = ok_or_fail(embedder::VectorEmbedder::new());
            let vec = ok_or_fail(embedder.embed_text(&text));
            println!("{}", json!({ "status": "success", "vector": vec }));
        }
        Commands::Index { corpus, path, name, format, strategy, words, root } => {
            let root = root_or_default(root);
            let mut c = ok_or_fail(store::Corpus::open(&root, corpus));
            let mut embedder = ok_or_fail(embedder::VectorEmbedder::new());
            let target = Path::new(path);
            let files: Vec<PathBuf> = if target.is_dir() {
                walkdir::WalkDir::new(target)
                    .into_iter()
                    .flatten()
                    .filter(|e| e.file_type().is_file())
                    .map(|e| e.into_path())
                    .filter(|p| loaders::SUPPORTED.contains(&loaders::detect_ext(p, None).as_str()))
                    .collect()
            } else {
                vec![target.to_path_buf()]
            };
            if files.is_empty() {
                fail(format!("No supported files found in {}", path));
            }
            let single = files.len() == 1;
            let mut results = Vec::new();
            let mut failures = 0;
            for f in &files {
                let display = if single { name.as_deref() } else { None };
                let rel = f.strip_prefix(target).ok().map(|p| p.to_string_lossy().replace('\\', "/"));
                let display = display.map(str::to_string).or(if single { None } else { rel });
                match c.index_file(f, display.as_deref(), format.as_deref(), strategy, (*words).max(20), &mut embedder) {
                    Ok(o) => results.push(serde_json::to_value(o).unwrap_or_default()),
                    Err(e) => {
                        failures += 1;
                        results.push(json!({ "status": "error", "file": f.to_string_lossy(), "error": e }));
                    }
                }
            }
            let status = if failures == 0 { "success" } else if failures < files.len() { "partial" } else { "error" };
            println!(
                "{}",
                json!({ "status": status, "corpus": corpus, "chunk_count": c.manifest.chunk_count, "documents": c.manifest.documents.len(), "results": results })
            );
            if failures == files.len() {
                std::process::exit(1);
            }
        }
        Commands::Search { corpus, query, query_file, top_k, max_words, expand, min_score, no_rerank, root } => {
            let root = root_or_default(root);
            let query = ok_or_fail(read_arg_or_file(query, query_file, "query"));
            let c = ok_or_fail(store::Corpus::open_existing(&root, corpus));
            let mut embedder = embedder::VectorEmbedder::new().ok();
            let mut reranker = if *no_rerank { None } else { ok_or_fail(reranker::Reranker::load()) };
            let opts = store::SearchOptions { top_k: *top_k, max_context_words: *max_words, expand: *expand, min_score: *min_score, rerank: !*no_rerank };
            let result = ok_or_fail(c.search(&query, &opts, embedder.as_mut(), reranker.as_mut()));
            println!("{}", json!({ "status": "success", "corpus": corpus, "result": result }));
        }
        Commands::List { corpus, root } => {
            let root = root_or_default(root);
            match corpus {
                Some(name) => {
                    let c = ok_or_fail(store::Corpus::open_existing(&root, name));
                    println!("{}", json!({ "status": "success", "corpus": c.manifest }));
                }
                None => println!("{}", json!({ "status": "success", "corpora": store::list_corpora(&root) })),
            }
        }
        Commands::Remove { corpus, doc, all, root } => {
            let root = root_or_default(root);
            if *all {
                ok_or_fail(store::Corpus::delete(&root, corpus));
                println!("{}", json!({ "status": "success", "deleted": corpus }));
            } else {
                let Some(doc) = doc else { fail("Provide --doc <id or name>, or --all".into()) };
                let mut c = ok_or_fail(store::Corpus::open_existing(&root, corpus));
                let removed = ok_or_fail(c.remove_document(doc));
                println!("{}", json!({ "status": "success", "removed": removed, "chunk_count": c.manifest.chunk_count }));
            }
        }
        Commands::Serve { port, host, root } => {
            let root = root_or_default(root);
            let rt = tokio::runtime::Runtime::new().unwrap_or_else(|e| fail(e.to_string()));
            rt.block_on(server::start_server(host.clone(), *port, root));
        }
    }
}
