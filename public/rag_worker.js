// RAG Worker for offloading all-MiniLM-L6-v2 embeddings calculation from the main thread
self.addEventListener('message', async (e) => {
  const { type, data, id } = e.data;
  
  if (type === 'ping') {
    try {
      await initEmbedder();
      self.postMessage({ type: 'pong', id });
    } catch (err) {
      self.postMessage({ type: 'pong', error: err.message, id });
    }
    return;
  }
  
  if (type === 'embed') {
    try {
      const embedding = await getEmbedding(data.text);
      self.postMessage({ type: 'embed_result', success: true, embedding, id });
    } catch (err) {
      self.postMessage({ type: 'embed_result', success: false, error: err.message, id });
    }
  }
});

let embedder = null;
let loadingPromise = null;

async function initEmbedder() {
  if (embedder) return embedder;
  if (loadingPromise) return loadingPromise;
  
  loadingPromise = (async () => {
    console.log('[RAG Worker] Loading transformers library...');
    importScripts('pdfjs/transformers.min.js');
    
    const { env, pipeline } = self.transformers;
    
    // Smart CDN Loader: Use CDN when accessed remotely to prevent tunnel download timeouts
    const isWebPreview = self.location.hostname !== '127.0.0.1' && self.location.hostname !== 'localhost';
    if (isWebPreview) {
      env.allowLocalModels = false;
      console.log('[RAG Worker] Web Preview detected. Using global Hugging Face CDN for embeddings...');
    } else {
      env.allowLocalModels = true; 
      env.localModelPath = './resources/models/';
      console.log('[RAG Worker] Local mode detected. Using local resources directory...');
    }
    
    console.log('[RAG Worker] Initializing pipeline feature-extraction...');
    embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { quantized: true });
    console.log('[RAG Worker] Pipeline initialized successfully.');
    return embedder;
  })();
  
  return loadingPromise;
}

async function getEmbedding(text) {
  const pipelineInstance = await initEmbedder();
  const out = await pipelineInstance(text, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}
