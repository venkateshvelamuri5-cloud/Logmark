use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct ChunkMetadata {
    pub source_file: Option<String>,
    pub date: Option<String>,
    pub department: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Chunk {
    pub text: String,
    pub metadata: Option<ChunkMetadata>,
}

/// A highly optimized Recursive Character Text Splitter in Rust
pub fn chunk_text_recursive(text: &str, max_words: usize) -> Vec<Chunk> {
    let separators = ["\n\n", "\n", ". ", " "];
    let mut chunks = Vec::new();

    fn split_recursive(t: &str, sep_idx: usize, max_w: usize, result: &mut Vec<Chunk>, seps: &[&str]) {
        let t = t.trim();
        if t.is_empty() { return; }
        
        let word_count = t.split_whitespace().count();
        if word_count <= max_w {
            result.push(Chunk { text: t.to_string(), metadata: None });
            return;
        }

        if sep_idx >= seps.len() {
            // Fallback: forcefully split by max_words if no separators worked
            let words: Vec<&str> = t.split_whitespace().collect();
            for chunk in words.chunks(max_w) {
                result.push(Chunk { text: chunk.join(" "), metadata: None });
            }
            return;
        }

        let sep = seps[sep_idx];
        let parts: Vec<&str> = t.split(sep).collect();
        
        let mut current_chunk = String::new();
        let mut current_words = 0;

        for part in parts {
            let part_words = part.split_whitespace().count();
            if current_words + part_words > max_w && !current_chunk.is_empty() {
                // If this single part is huge, recurse on it
                if part_words > max_w {
                    result.push(Chunk { text: current_chunk.trim().to_string(), metadata: None });
                    current_chunk.clear();
                    current_words = 0;
                    split_recursive(part, sep_idx + 1, max_w, result, seps);
                    continue;
                } else {
                    result.push(Chunk { text: current_chunk.trim().to_string(), metadata: None });
                    current_chunk.clear();
                    current_words = 0;
                }
            }
            
            if !current_chunk.is_empty() {
                current_chunk.push_str(sep);
            }
            current_chunk.push_str(part);
            current_words += part_words;
        }

        if !current_chunk.trim().is_empty() {
            result.push(Chunk { text: current_chunk.trim().to_string(), metadata: None });
        }
    }

    split_recursive(text, 0, max_words, &mut chunks, &separators);
    chunks
}
