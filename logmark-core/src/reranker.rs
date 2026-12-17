//! Optional cross-encoder reranker (e.g. ms-marco-MiniLM-L-6-v2 exported to
//! ONNX). It reads the question and a passage together, so it judges "does
//! this passage answer this question" far better than comparing two separate
//! embeddings. Loaded from <models>/reranker/ when present; skipped otherwise.

use std::path::PathBuf;

use ort::{session::Session, value::Tensor};
use tokenizers::{Tokenizer, TruncationParams};

use crate::embedder::{load_session, model_dir};

const MAX_TOKENS: usize = 384;
const BATCH_SIZE: usize = 16;

pub struct Reranker {
    session: Session,
    tokenizer: Tokenizer,
    has_type_ids: bool,
}

fn find_model(dir: &PathBuf) -> Option<PathBuf> {
    ["model.onnx", "model_quantized.onnx", "onnx/model.onnx", "onnx/model_quantized.onnx"]
        .iter()
        .map(|f| dir.join(f))
        .find(|p| p.exists())
}

pub fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

impl Reranker {
    /// Ok(None) when no reranker model is installed.
    pub fn load() -> Result<Option<Self>, String> {
        let dir = model_dir().join("reranker");
        let tokenizer_path = dir.join("tokenizer.json");
        let Some(model_path) = find_model(&dir) else { return Ok(None) };
        if !tokenizer_path.exists() {
            return Ok(None);
        }
        let _ = ort::init().with_name("logmark").commit();
        let session = load_session(&model_path)?;
        let has_type_ids = session.inputs().iter().any(|i| i.name() == "token_type_ids");
        let mut tokenizer = Tokenizer::from_file(&tokenizer_path).map_err(|e| e.to_string())?;
        tokenizer.with_padding(None);
        tokenizer
            .with_truncation(Some(TruncationParams { max_length: MAX_TOKENS, ..Default::default() }))
            .map_err(|e| e.to_string())?;
        Ok(Some(Reranker { session, tokenizer, has_type_ids }))
    }

    /// Relevance probability (0-1) of each passage for the query.
    pub fn score(&mut self, query: &str, passages: &[&str]) -> Result<Vec<f32>, String> {
        let pairs: Vec<tokenizers::EncodeInput> = passages.iter().map(|p| (query, *p).into()).collect();
        let encodings = self.tokenizer.encode_batch(pairs, true).map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(passages.len());
        for batch in encodings.chunks(BATCH_SIZE) {
            let seq_len = batch.iter().map(|e| e.get_ids().len()).max().unwrap_or(0).max(1);
            let n = batch.len();
            let mut ids = vec![0i64; n * seq_len];
            let mut mask = vec![0i64; n * seq_len];
            let mut type_ids = vec![0i64; n * seq_len];
            for (b, enc) in batch.iter().enumerate() {
                for (t, &id) in enc.get_ids().iter().enumerate() {
                    ids[b * seq_len + t] = id as i64;
                    mask[b * seq_len + t] = 1;
                    type_ids[b * seq_len + t] = enc.get_type_ids()[t] as i64;
                }
            }
            let shape = vec![n, seq_len];
            let mut feed: Vec<(&str, ort::session::SessionInputValue)> = vec![
                ("input_ids", Tensor::from_array((shape.clone(), ids)).map_err(|e| e.to_string())?.into()),
                ("attention_mask", Tensor::from_array((shape.clone(), mask)).map_err(|e| e.to_string())?.into()),
            ];
            if self.has_type_ids {
                feed.push(("token_type_ids", Tensor::from_array((shape, type_ids)).map_err(|e| e.to_string())?.into()));
            }
            let outputs = self.session.run(feed).map_err(|e| e.to_string())?;
            let (_, data) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
            // logits are [n, 1] (or [n, 2] for two-class heads: take "relevant").
            let per = (data.len() / n).max(1);
            for b in 0..n {
                let logit = data[b * per + per - 1];
                out.push(sigmoid(logit));
            }
        }
        Ok(out)
    }
}
