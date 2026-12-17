use std::path::{Path, PathBuf};
use ort::{inputs, session::Session, value::Tensor};
use tokenizers::{Tokenizer, TruncationParams};

/// Max tokens per text. The bundled MiniLM model was trained at 256; the
/// tokenizer.json shipped with it truncated at 128 and padded every input to
/// 128, which cut chunks in half and diluted short texts with padding.
const MAX_TOKENS: usize = 256;
const BATCH_SIZE: usize = 32;

pub struct VectorEmbedder {
    session: Session,
    tokenizer: Tokenizer,
    pub model_id: String,
}

/// Finds resources/models: $LOGMARK_MODEL_DIR, next to the executable (or two
/// levels up from target/release), then the working directory.
pub fn model_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("LOGMARK_MODEL_DIR") {
        return PathBuf::from(dir);
    }
    let rel = Path::new("resources").join("models");
    if let Ok(exe) = std::env::current_exe() {
        for base in exe.ancestors().skip(1).take(3) {
            let candidate = base.join(&rel);
            if candidate.join("model.onnx").exists() {
                return candidate;
            }
        }
    }
    rel
}

/// Physical cores: hyper-threads add little for this kind of matrix maths.
pub fn onnx_threads() -> usize {
    std::env::var("LOGMARK_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(num_cpus::get_physical)
        .max(1)
}

pub fn load_session(path: &Path) -> Result<Session, String> {
    Session::builder()
        .map_err(|e| e.to_string())?
        .with_intra_threads(onnx_threads())
        .map_err(|e| e.to_string())?
        .commit_from_file(path)
        .map_err(|e| e.to_string())
}

impl VectorEmbedder {
    pub fn new() -> Result<Self, String> {
        let _ = ort::init().with_name("logmark").commit();

        let dir = model_dir();
        let model_path = dir.join("model.onnx");
        let tokenizer_path = dir.join("tokenizer.json");
        if !model_path.exists() || !tokenizer_path.exists() {
            return Err(format!("Embedding model not found in {}. Run download_model.py", dir.display()));
        }

        let session = load_session(&model_path)?;

        let mut tokenizer = Tokenizer::from_file(&tokenizer_path).map_err(|e| e.to_string())?;
        tokenizer.with_padding(None);
        tokenizer
            .with_truncation(Some(TruncationParams { max_length: MAX_TOKENS, ..Default::default() }))
            .map_err(|e| e.to_string())?;

        let size = std::fs::metadata(&model_path).map(|m| m.len()).unwrap_or(0);
        Ok(Self { session, tokenizer, model_id: format!("model.onnx:{}:{}", size, MAX_TOKENS) })
    }

    pub fn embed_text(&mut self, text: &str) -> Result<Vec<f32>, String> {
        self.embed_batch(&[text]).map(|mut v| v.remove(0))
    }

    /// Embeds texts in batches. Each vector is mean-pooled over real tokens
    /// only (attention mask) and L2-normalised, so a dot product is the cosine.
    /// Texts are batched by token length so short texts aren't padded to the
    /// length of long ones; results come back in input order.
    pub fn embed_batch(&mut self, texts: &[&str]) -> Result<Vec<Vec<f32>>, String> {
        let encodings = self.tokenizer.encode_batch(texts.to_vec(), true).map_err(|e| e.to_string())?;
        let mut order: Vec<usize> = (0..encodings.len()).collect();
        order.sort_by_key(|&i| encodings[i].get_ids().len());

        let mut out: Vec<Vec<f32>> = vec![Vec::new(); texts.len()];
        for batch in order.chunks(BATCH_SIZE) {
            let seq_len = batch.iter().map(|&i| encodings[i].get_ids().len()).max().unwrap_or(0).max(1);
            let n = batch.len();

            let mut ids = vec![0i64; n * seq_len];
            let mut mask = vec![0i64; n * seq_len];
            let mut type_ids = vec![0i64; n * seq_len];
            for (b, &i) in batch.iter().enumerate() {
                let enc = &encodings[i];
                for (t, &id) in enc.get_ids().iter().enumerate() {
                    ids[b * seq_len + t] = id as i64;
                    mask[b * seq_len + t] = 1;
                    type_ids[b * seq_len + t] = enc.get_type_ids()[t] as i64;
                }
            }

            let shape = vec![n, seq_len];
            let outputs = self
                .session
                .run(inputs![
                    "input_ids" => Tensor::from_array((shape.clone(), ids)).map_err(|e| e.to_string())?,
                    "attention_mask" => Tensor::from_array((shape.clone(), mask.clone())).map_err(|e| e.to_string())?,
                    "token_type_ids" => Tensor::from_array((shape, type_ids)).map_err(|e| e.to_string())?
                ])
                .map_err(|e| e.to_string())?;

            let (out_shape, data) = outputs["last_hidden_state"]
                .try_extract_tensor::<f32>()
                .map_err(|e| e.to_string())?;
            let dim = *out_shape.last().ok_or("Model returned an empty shape")? as usize;

            for (b, &i) in batch.iter().enumerate() {
                let mut pooled = vec![0.0f32; dim];
                let mut count = 0.0f32;
                for t in 0..seq_len {
                    if mask[b * seq_len + t] == 0 {
                        continue;
                    }
                    let row = &data[(b * seq_len + t) * dim..(b * seq_len + t + 1) * dim];
                    for (p, v) in pooled.iter_mut().zip(row) {
                        *p += v;
                    }
                    count += 1.0;
                }
                let norm = pooled.iter().map(|v| (v / count.max(1.0)).powi(2)).sum::<f32>().sqrt();
                for p in pooled.iter_mut() {
                    *p /= count.max(1.0);
                    if norm > 0.0 {
                        *p /= norm;
                    }
                }
                out[i] = pooled;
            }
        }
        Ok(out)
    }
}
