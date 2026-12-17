// Client for the logmark-core document engine (:8080), shared by the chat
// (index.html) and the Developer Studio (studio.html), so documents and
// knowledge bases are read, searched and grounded the same way everywhere.
(function () {
  const ENGINE_URL = 'http://localhost:8080';
  const NOT_FOUND_DOCS = "I couldn't find this in the attached documents.";
  const NOT_FOUND_KB = "I couldn't find this in the knowledge base.";

  // Tested wording (Qwen2.5-3B / Llama-3.2-3B): facts only from the
  // passages, but the model may apply them to the user's scenario. The
  // refusal line comes last and is narrow: placed earlier, 3B models
  // over-refuse scenario questions.
  function groundingRules(notFoundReply) {
    return 'GROUNDING RULES (mandatory):\n' +
      '1. Use ONLY the facts, rules and numbers in the numbered passages above. Do not use general knowledge or outside facts.\n' +
      '2. Questions often describe a situation (for example "I joined 7 months ago..."). Answer them by applying the rules in the passages to that situation: calculate, compare or check eligibility, showing your working step by step.\n' +
      '3. Cite the passage number for each rule you use, e.g. [1] or [2][3]. Quote numbers exactly as written.\n' +
      '4. If the question leaves out a detail you need, say what you assumed.\n' +
      '5. If the passages cover only part of the question, answer that part and say which part is not covered.\n' +
      '6. Only if no passage relates to the question at all, reply exactly: "' + notFoundReply + '"';
  }

  // "part of the documents": without it 3B models treat the block as outside
  // the numbered passages and refuse list questions it answers.
  const CALC_NOTE = 'The CALCULATED FROM THE FULL SPREADSHEET block is part of the documents: the app computed it from every row of the spreadsheet and it is exact. For counts, totals, averages, highest/lowest and lists of rows, answer from it (cite it as "calculated from the spreadsheet"); do not count the passages yourself.';

  // Engine-computed spreadsheet facts as a prompt block ('' if none).
  function computedBlock(result) {
    const parts = (result && result.computed || []).map(a => a.text).filter(Boolean);
    return parts.length ? '=== CALCULATED FROM THE FULL SPREADSHEET ===\n' + parts.join('\n\n') + '\n=== END CALCULATED FROM THE FULL SPREADSHEET ===' : '';
  }

  async function call(path, opts) {
    let res;
    try {
      res = await fetch(ENGINE_URL + path, opts);
    } catch (e) {
      throw new Error('the document engine is not running on port 8080');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  // Reads files without indexing them (PDF incl. scanned pages via OCR, Word,
  // Excel, CSV, text). Returns [{ name, status, chunks, tables, error }].
  async function extractFiles(files, strategy) {
    const fd = new FormData();
    if (strategy) fd.append('strategy', strategy);
    for (const f of files) fd.append('file', f);
    const data = await call('/api/extract', { method: 'POST', body: fd });
    return data.files || [];
  }

  async function query(corpus, question, maxContextTokens) {
    const data = await call('/api/ephemeral/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: question, corpus, top_k: 8, max_context_tokens: maxContextTokens || 1500 }),
    });
    if (!data.result && data.paragraphs) {
      throw new Error('an outdated document engine is running on port 8080. Close it and start logmark-core\\target\\release\\logmark-core.exe serve');
    }
    return data.result || null;
  }

  function corpusName(prefix, id) {
    return (prefix + '_' + String(id || 'default')).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  }

  // Cheap content fingerprint (FNV-1a) so a knowledge base is re-indexed
  // only when it changes.
  function fingerprint(chunks, tables) {
    let h = 0x811c9dc5;
    const add = s => {
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    };
    for (const c of chunks) add((c.src || '') + '\u0000' + (c.text || '') + '\u0001');
    add(JSON.stringify(tables || []));
    return chunks.length + '-' + h.toString(16);
  }

  // Knowledge-base chunks are stored as { text, src, page?, sheet?, heading? };
  // spreadsheet tables travel in the same list as { src, table: {...} }.
  function splitTables(kbChunks) {
    const chunks = [], tables = [];
    for (const c of kbChunks || []) {
      if (c && c.table) tables.push({ src: c.src, ...c.table });
      else if (c && c.text) chunks.push(c);
    }
    return { chunks, tables };
  }

  const synced = {};
  // Builds/refreshes an engine corpus from a knowledge base. Returns the
  // corpus name, or null if the engine is unavailable.
  async function syncKnowledgeBase(corpus, kbChunks, kbTables) {
    const split = splitTables(kbChunks);
    const tables = (kbTables || []).concat(split.tables);
    if (!split.chunks.length) return null;
    const version = fingerprint(split.chunks, tables);
    if (synced[corpus] === version) return corpus;
    const docs = new Map();
    const doc = name => {
      if (!docs.has(name)) docs.set(name, { name, chunks: [], tables: [] });
      return docs.get(name);
    };
    for (const c of split.chunks) {
      doc(c.src || 'Knowledge base').chunks.push({ text: c.text, page: c.page, page_end: c.page_end, sheet: c.sheet, heading: c.heading, overlap: c.overlap || 0 });
    }
    for (const t of tables) {
      const name = t.src || t.source || 'Knowledge base';
      if (docs.has(name)) doc(name).tables.push({ source: name, sheet: t.sheet, headers: t.headers, rows: t.rows });
    }
    try {
      await call('/api/corpus/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ corpus, version, documents: [...docs.values()] }),
      });
      synced[corpus] = version;
      return corpus;
    } catch (e) {
      console.warn('[Engine] Knowledge base sync failed, using in-browser search:', e.message);
      return null;
    }
  }

  window.LogmarkEngine = {
    ENGINE_URL, NOT_FOUND_DOCS, NOT_FOUND_KB, CALC_NOTE,
    groundingRules, computedBlock, extractFiles, query, corpusName, splitTables, syncKnowledgeBase,
  };
})();
