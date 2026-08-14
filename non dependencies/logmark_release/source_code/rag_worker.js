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
    // Load Transformers.js from CDN
    importScripts('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js');
    
    const { env, pipeline } = self.transformers;
    env.allowLocalModels = false; // load from HuggingFace CDN and cache via Cache API
    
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
