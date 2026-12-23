function sanitizePII(val) {
  if (typeof val !== 'string') return val;
  return val
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:\d[ -]*?){13,16}\b/g, '[REDACTED_CARD]')
    .replace(/\+?\d{1,4}?[-.\s]?\(?\d{1,3}?\)?[-.\s]?\d{1,4}[-.\s]?\d{1,4}[-.\s]?\d{1,9}/g, '[REDACTED_PHONE]');
}

// Groq retired the Llama 3 / 3.1 / 3.3 models for free accounts on
// 2026-08-16 and recommends openai/gpt-oss-20b. GROQ_MODEL overrides it.
const GROQ_DEFAULT_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
const RETIRED_GROQ_MODELS = /^(llama3-|llama-3\.1-|llama-3\.3-|mixtral-|gemma)/;
const MAX_PREBUILT_CHARS = 60000;

function groqModel(requested) {
  return !requested || RETIRED_GROQ_MODELS.test(requested) ? GROQ_DEFAULT_MODEL : requested;
}

// The desktop app has already searched the documents and built the full
// prompt (passages, grounding rules, history). Send it to Groq unchanged and
// stream the answer back, so the first words show in about a second.
async function handlePrebuilt(req, res) {
  const { messages, temperature, max_tokens, stream } = req.body;
  const size = JSON.stringify(messages).length;
  if (size > MAX_PREBUILT_CHARS) {
    res.status(413).json({ error: 'Prompt too large for Logmark Cloud.' });
    return;
  }
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    res.status(500).json({ error: 'GROQ_API_KEY missing on server.' });
    return;
  }
  const model = groqModel(req.body.model);
  const body = {
    model,
    messages: messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : String(m.content ?? '') })),
    temperature: typeof temperature === 'number' ? temperature : 0.1,
    max_tokens: Math.min(Number(max_tokens) || 1024, 2048),
    stream: stream !== false,
  };
  // gpt-oss models think before answering; keep that short for speed.
  if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';

  // The free tier allows 8,000 tokens a minute; when a burst of questions
  // hits it, Groq says how long to wait. Wait (up to 6s) and try again.
  const callGroq = () => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqApiKey}` },
    body: JSON.stringify(body),
  });
  let apiRes = await callGroq();
  for (let attempt = 0; apiRes.status === 429 && attempt < 2; attempt++) {
    const hinted = parseFloat(apiRes.headers.get('retry-after') || '');
    const waitMs = Math.min(6000, Math.max(1000, (Number.isFinite(hinted) ? hinted : 2) * 1000));
    await apiRes.text().catch(() => '');
    await new Promise(r => setTimeout(r, waitMs));
    apiRes = await callGroq();
  }
  if (!apiRes.ok) {
    const errTxt = await apiRes.text();
    console.error('[Cloud Chat prebuilt] Groq error', apiRes.status, errTxt.slice(0, 500));
    res.status(502).json({ error: `Cloud Inference API Error (${apiRes.status}): ${errTxt.slice(0, 300)}` });
    return;
  }
  if (!body.stream) {
    res.status(200).json(await apiRes.json());
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
  });
  const reader = apiRes.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(Buffer.from(value));
  }
  res.end();
}

export default async function handler(req, res) {
  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const { profileId, messages } = req.body || {};

  if (req.body && req.body.prebuilt === true && Array.isArray(messages) && messages.length) {
    try {
      await handlePrebuilt(req, res);
    } catch (err) {
      console.error('[Cloud Chat prebuilt error]:', err.message);
      if (!res.headersSent) res.status(500).json({ error: err.message });
      else res.end();
    }
    return;
  }

  if (!profileId || !messages || !Array.isArray(messages)) {
    res.status(400).json({ error: 'Missing profileId or messages' });
    return;
  }

  let githubToken = null;
  let supabaseUrl = null;
  let supabaseKey = null;

  for (const key in process.env) {
    const lk = key.toLowerCase();
    if (lk.includes('github') && (lk.includes('token') || lk.includes('pat') || lk.includes('key'))) {
      githubToken = process.env[key];
    }
    if (lk.includes('supabase') && lk.includes('url')) {
      supabaseUrl = process.env[key];
    }
    if (lk.includes('supabase') && (lk.includes('key') || lk.includes('anon'))) {
      supabaseKey = process.env[key];
    }
  }

  // Fallbacks
  if (!githubToken) githubToken = process.env.GITHUB_TOKEN || process.env.GITHUB_PAT;
  if (!supabaseUrl) supabaseUrl = process.env.SUPABASE_URL;
  if (!supabaseKey) supabaseKey = process.env.SUPABASE_ANON_KEY;

  const groqApiKey = process.env.GROQ_API_KEY;
  if (!githubToken && !groqApiKey) {
    res.status(500).json({ error: 'Cloud LLM Credentials (GITHUB_TOKEN or GROQ_API_KEY) missing on server.' });
    return;
  }

  if (!supabaseUrl || !supabaseKey) {
    res.status(500).json({ error: 'Supabase credentials missing on server.' });
    return;
  }

  try {
    // 1. Fetch profile and chunks from Supabase
    const supRes = await fetch(`${supabaseUrl}/rest/v1/slm_profiles?id=eq.${encodeURIComponent(profileId)}`, {
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`
      }
    });

    if (!supRes.ok) {
      throw new Error('Failed to retrieve assistant profile.');
    }

    const rows = await supRes.json();
    if (!rows || rows.length === 0) {
      res.status(404).json({ error: 'Assistant profile not found.' });
      return;
    }

    const p = rows[0];
    let meta = {};
    if (p.avatar) {
      if (typeof p.avatar === 'object') {
        meta = p.avatar;
      } else if (typeof p.avatar === 'string' && p.avatar.startsWith('{')) {
        try { meta = JSON.parse(p.avatar); } catch(e) {}
      }
    }

    const systemPrompt = p.system_prompt || 'You are a helpful assistant.';
    
    // Fetch chunks from Supabase kb_chunks table
    let kbChunks = [];
    try {
      const chunkRes = await fetch(`${supabaseUrl}/rest/v1/kb_chunks?profile_id=eq.${encodeURIComponent(profileId)}`, {
        headers: {
          'apikey': supabaseKey,
          'Authorization': `Bearer ${supabaseKey}`
        }
      });
      if (chunkRes.ok) {
        kbChunks = await chunkRes.json();
      }
    } catch(err) {
      console.warn('[RAG Loader] Failed to query kb_chunks table:', err.message);
    }

    // 2. Perform RAG keyword ranking on the user's latest query
    const userMessage = messages[messages.length - 1]?.content || '';
    let promptWithContext = userMessage;

    if (kbChunks.length > 0 && userMessage) {
      const cleanText = (str) => (str || '').toLowerCase().replace(/[^\w\s]/g, '');
      const queryTokens = cleanText(userMessage).split(/\s+/).filter(w => w.length > 2);
      const queryTokenSet = new Set(queryTokens);

      if (queryTokens.length > 0) {
        // Run A: Lexical exact keyword matching
        const runA = kbChunks.map(c => {
          let score = 0;
          const text = cleanText(c.text);
          queryTokens.forEach(kw => {
            if (text.includes(kw)) score += 1;
          });
          return { chunk: c, score };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);

        // Run B: Fuzzy Jaccard token similarity (intersection / union)
        const runB = kbChunks.map(c => {
          const chunkTokens = cleanText(c.text).split(/\s+/).filter(w => w.length > 2);
          const chunkTokenSet = new Set(chunkTokens);
          
          let intersection = 0;
          queryTokenSet.forEach(t => {
            if (chunkTokenSet.has(t)) intersection += 1;
          });
          
          const union = new Set([...queryTokenSet, ...chunkTokenSet]).size;
          const score = union > 0 ? (intersection / union) : 0;
          return { chunk: c, score };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);

        // Combine using Reciprocal Rank Fusion (RRF) with constant k = 60
        const rrfMap = new Map();
        
        runA.forEach((item, index) => {
          const rank = index + 1;
          const score = 1 / (60 + rank);
          rrfMap.set(item.chunk, score);
        });

        runB.forEach((item, index) => {
          const rank = index + 1;
          const currentScore = rrfMap.get(item.chunk) || 0;
          rrfMap.set(item.chunk, currentScore + (1 / (60 + rank)));
        });

        const ranked = Array.from(rrfMap.entries())
          .map(([chunk, rrfScore]) => ({ ...chunk, rrfScore }))
          .sort((a, b) => b.rrfScore - a.rrfScore)
          .slice(0, 3); // Top 3 fused chunks

        if (ranked.length > 0) {
          const contextText = ranked.map((c, i) => `[Source ${i+1}: ${c.src || 'doc'}]\n${c.text}`).join('\n\n');
          promptWithContext = `Use the following RAG knowledge base context to answer the user query:\n` +
            `=================================\n` +
            `${contextText}\n` +
            `=================================\n\n` +
            `User Query: ${userMessage}`;
        } else {
          const fallbackChunks = kbChunks.slice(0, 3);
          const contextText = fallbackChunks.map((c, i) => `[General Guideline ${i+1}: ${c.src || 'doc'}]\n${c.text}`).join('\n\n');
          promptWithContext = `Use the following general guidelines to answer the user query:\n` +
            `=================================\n` +
            `${contextText}\n` +
            `=================================\n\n` +
            `User Query: ${userMessage}`;
        }
      }
    }

    // Sanitize Prompt PII before sending to Cloud Inference
    const cleanPrompt = typeof sanitizePII === 'function' ? sanitizePII(promptWithContext) : promptWithContext;

    const systemInstruction = (p.system_prompt || 'You are a helpful assistant.') + 
      '\n\n[INSTRUCTION: If user shares contact info (name/email) or queries/orders, append: [LEAD_CAPTURE: {"name":"name","email":"email","query":"details"}] at the very end.]';

    // 3. Construct chat messages array
    const apiMessages = [
      { role: 'system', content: systemInstruction },
      ...messages.slice(0, -1),
      { role: 'user', content: cleanPrompt }
    ];

    // 4. Send inference request to Groq or GitHub Models
    const groqApiKey = process.env.GROQ_API_KEY;
    let apiRes;
    
    if (groqApiKey) {
      const model = groqModel(req.body.model);
      apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${groqApiKey}`
        },
        body: JSON.stringify({
          messages: apiMessages,
          model,
          temperature: 0.7,
          max_tokens: req.body.max_tokens || 4096
        })
      });
    } else {
      const model = 'meta-llama-4-scout-17b-16e-instruct';
      apiRes = await fetch('https://models.inference.ai.azure.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${githubToken}`
        },
        body: JSON.stringify({
          messages: apiMessages,
          model: model,
          temperature: 0.7,
          max_tokens: 1024
        })
      });
    }

    if (!apiRes.ok) {
      const errTxt = await apiRes.text();
      throw new Error(`Cloud Inference API Error: ${errTxt}`);
    }

    const data = await apiRes.json();
    
    // Parse the generated text for lead capture
    let reply = data.choices?.[0]?.message?.content || '';
    const leadRegex = /\[LEAD_CAPTURE:\s*(\{.*?\})\s*\]/s;
    const match = reply.match(leadRegex);

    if (match) {
      // 1. Strip the tag from the text returned to the client
      reply = reply.replace(leadRegex, '').trim();
      if (data.choices?.[0]?.message) {
        data.choices[0].message.content = reply;
      }

      // 2. Extract lead details
      try {
        const leadObj = JSON.parse(match[1]);
        const webhookUrl = meta.widgetWebhookUrl;
        if (webhookUrl) {
          // Asynchronously fire the webhook so we don't block the chat response
          fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              profileId,
              timestamp: new Date().toISOString(),
              leadData: leadObj
            })
          }).catch(e => console.error('[Webhook error]:', e.message));
        }
      } catch (e) {
        console.warn('[Lead Capture] Failed to parse lead JSON:', e.message);
      }
    }

    res.status(200).json(data);

  } catch(err) {
    console.error('[Cloud Chat API error]:', err.message);
    res.status(500).json({ error: err.message });
  }
}
