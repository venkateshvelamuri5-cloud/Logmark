/**
 * ═══════════════════════════════════════════════════════════
 *  Logmark Evaluation Store — Dual-Mode (IndexedDB + Supabase)
 *
 *  DUAL-WRITE ARCHITECTURE:
 *    - IndexedDB is ALWAYS written (local-first, offline-capable)
 *    - When Supabase is the active DB adapter, eval logs and gold
 *      standard Q&A also sync to cloud tables (eval_logs, gold_standard_qa)
 *    - Reads prefer Supabase (cross-device freshness) but fall back
 *      to IndexedDB when Supabase is unavailable or the request fails
 *
 *  COMMUNITY USERS (no Supabase):  IndexedDB only — fully offline
 *  SUPABASE USERS:                 IndexedDB + cloud sync — cross-device
 * ═══════════════════════════════════════════════════════════
 */

const EvalStore = {
  DB_NAME: 'logmark_eval',
  DB_VERSION: 1,
  db: null,

  // ── Supabase detection ──────────────────────────────────
  // Checks both SLM_CONFIG (from db-adapter.js, loaded in Studio/Forge)
  // and DB_CONFIG (from config.js, loaded in Orchestrator and everywhere)
  _isSupabase() {
    try {
      // Check SLM_CONFIG (db-adapter.js)
      if (typeof SLM_CONFIG !== 'undefined' && SLM_CONFIG.DB_ADAPTER === 'supabase'
        && SLM_CONFIG.SUPABASE_URL && SLM_CONFIG.SUPABASE_ANON_KEY) return true;
      // Check DB_CONFIG (config.js — available even without db-adapter.js)
      if (typeof DB_CONFIG !== 'undefined' && DB_CONFIG.adapter === 'supabase'
        && DB_CONFIG.supabaseUrl && DB_CONFIG.supabaseKey) return true;
    } catch (e) {}
    return false;
  },

  _supabaseHeaders() {
    const key = this._getSupabaseKey();
    return {
      'Content-Type': 'application/json',
      'apikey': key,
      'Authorization': 'Bearer ' + key,
    };
  },

  _supabaseUrl() {
    return this._getSupabaseUrl() + '/rest/v1';
  },

  _getSupabaseUrl() {
    if (typeof SLM_CONFIG !== 'undefined' && SLM_CONFIG.SUPABASE_URL) return SLM_CONFIG.SUPABASE_URL;
    if (typeof DB_CONFIG !== 'undefined' && DB_CONFIG.supabaseUrl) return DB_CONFIG.supabaseUrl;
    return '';
  },

  _getSupabaseKey() {
    if (typeof SLM_CONFIG !== 'undefined' && SLM_CONFIG.SUPABASE_ANON_KEY) return SLM_CONFIG.SUPABASE_ANON_KEY;
    if (typeof DB_CONFIG !== 'undefined' && DB_CONFIG.supabaseKey) return DB_CONFIG.supabaseKey;
    return '';
  },

  // ── IndexedDB init ───────────────────────────────────────
  async init() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.DB_NAME, this.DB_VERSION);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('evaluation_logs')) {
          const logs = db.createObjectStore('evaluation_logs', { keyPath: 'id', autoIncrement: true });
          logs.createIndex('timestamp', 'timestamp', { unique: false });
          logs.createIndex('profile_id', 'profile_id', { unique: false });
          logs.createIndex('match_tier', 'match_tier', { unique: false });
          logs.createIndex('question_type', 'question_type', { unique: false });
        }
        if (!db.objectStoreNames.contains('gold_standard_qa')) {
          const gs = db.createObjectStore('gold_standard_qa', { keyPath: 'id', autoIncrement: true });
          gs.createIndex('profile_id', 'profile_id', { unique: false });
        }
        if (!db.objectStoreNames.contains('rlhf_feedback')) {
          const rf = db.createObjectStore('rlhf_feedback', { keyPath: 'id', autoIncrement: true });
          rf.createIndex('profile_id', 'profile_id', { unique: false });
          rf.createIndex('signal', 'signal', { unique: false });
          rf.createIndex('created_at', 'created_at', { unique: false });
          rf.createIndex('promoted_to_gold', 'promoted_to_gold', { unique: false });
        }
      };
    });
  },

  // ── ADD EVAL LOG (dual-write) ────────────────────────────
  async addEvalLog(entry) {
    await this.init();
    entry.timestamp = entry.timestamp || new Date().toISOString();

    // Always write to IndexedDB
    try {
      const tx = this.db.transaction('evaluation_logs', 'readwrite');
      tx.objectStore('evaluation_logs').add(entry);
    } catch (e) { console.warn('[EvalStore] IndexedDB write failed:', e.message); }

    // Dual-write to Supabase if active
    if (this._isSupabase()) {
      try {
        await fetch(this._supabaseUrl() + '/eval_logs', {
          method: 'POST',
          headers: { ...this._supabaseHeaders(), 'Prefer': 'return=minimal' },
          body: JSON.stringify({
            profile_id: entry.profile_id,
            timestamp: entry.timestamp,
            user_question: entry.user_question || null,
            slm_answer: entry.slm_answer || null,
            gold_answer: entry.gold_answer || null,
            context: entry.context || null,
            match_tier: entry.match_tier || 2,
            question_type: entry.question_type || 'uncovered',
            faithfulness_score: entry.faithfulness_score || 0,
            accuracy_score: entry.accuracy_score ?? null,
            completeness_score: entry.completeness_score || 0,
            overall_score: entry.overall_score || 0,
            critique: entry.critique || null,
            model_key: entry.model_key || null,
          }),
        });
      } catch (e) { console.warn('[EvalStore] Supabase sync failed (will use local):', e.message); }
    }
  },

  // ── GET EVAL LOGS (prefer Supabase, fall back to IndexedDB) ──
  async getEvalLogs(profileId, options = {}) {
    const { days = 30, matchTier = null } = options;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();

    // Try Supabase first (cross-device freshness)
    if (this._isSupabase()) {
      try {
        let qs = `profile_id=eq.${encodeURIComponent(profileId)}&timestamp=gte.${cutoff}&order=timestamp.desc&limit=1000`;
        if (matchTier !== null) qs += `&match_tier=eq.${matchTier}`;
        const r = await fetch(this._supabaseUrl() + '/eval_logs?' + qs, { headers: this._supabaseHeaders() });
        if (r.ok) {
          const rows = await r.json();
          if (rows && rows.length >= 0) return rows.map(r => ({
            id: r.id,
            profile_id: r.profile_id,
            timestamp: r.timestamp,
            user_question: r.user_question,
            slm_answer: r.slm_answer,
            gold_answer: r.gold_answer,
            context: r.context,
            match_tier: r.match_tier,
            question_type: r.question_type,
            faithfulness_score: r.faithfulness_score,
            accuracy_score: r.accuracy_score,
            completeness_score: r.completeness_score,
            overall_score: r.overall_score,
            critique: r.critique,
            model_key: r.model_key,
          }));
        }
      } catch (e) { console.warn('[EvalStore] Supabase read failed, falling back to local:', e.message); }
    }

    // Fall back to IndexedDB, then merge server-side production eval logs
    await this.init();
    const localLogs = await new Promise((resolve, reject) => {
      const tx = this.db.transaction('evaluation_logs', 'readonly');
      const idx = tx.objectStore('evaluation_logs').index('profile_id');
      const range = IDBKeyRange.only(profileId);
      const results = [];
      idx.openCursor(range).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          const val = cursor.value;
          if (val.timestamp >= cutoff && (matchTier === null || val.match_tier === matchTier)) {
            results.push(val);
          }
          cursor.continue();
        } else { resolve(results); }
      };
      idx.onerror = () => reject(idx.error);
    });
    return this._mergeServerLogs(localLogs, profileId, days);
  },

  // ── GET ALL EVAL LOGS (for Orchestrator admin cross-profile view) ──
  async getAllEvalLogs(days = 30) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();

    if (this._isSupabase()) {
      try {
        const qs = `timestamp=gte.${cutoff}&order=timestamp.desc&limit=5000`;
        const r = await fetch(this._supabaseUrl() + '/eval_logs?' + qs, { headers: this._supabaseHeaders() });
        if (r.ok) return await r.json();
      } catch (e) { console.warn('[EvalStore] Supabase getAll failed:', e.message); }
    }

    // Fall back: gather from all profiles in IndexedDB, then merge server logs
    await this.init();
    const localLogs = await new Promise((resolve, reject) => {
      const tx = this.db.transaction('evaluation_logs', 'readonly');
      const idx = tx.objectStore('evaluation_logs').index('timestamp');
      const results = [];
      idx.openCursor(IDBKeyRange.lowerBound(cutoff)).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) { results.push(cursor.value); cursor.continue(); }
        else resolve(results);
      };
    });
    return this._mergeServerLogs(localLogs, null, days);
  },

  // ── SERVER-SIDE PRODUCTION LOG MERGE (local mode) ─────────
  // The Node server auto-evaluates deployed-assistant traffic and stores
  // results in JSONL files; merge them so timelines include production usage.
  async _fetchServerLogs(profileId, days) {
    try {
      const qs = profileId
        ? '?profile_id=' + encodeURIComponent(profileId) + '&days=' + days
        : '?all=1&days=' + days;
      const r = await fetch('/api/get-eval-logs' + qs);
      if (!r.ok) return [];
      const d = await r.json();
      return Array.isArray(d.logs) ? d.logs : [];
    } catch (e) { return []; }
  },

  async _mergeServerLogs(localLogs, profileId, days) {
    if (this._isSupabase()) return localLogs; // cloud mode already receives server pushes
    const serverLogs = await this._fetchServerLogs(profileId, days);
    if (!serverLogs.length) return localLogs;
    const seen = new Set(localLogs.map(l => (l.timestamp || '') + '|' + (l.user_question || '').slice(0, 60)));
    const merged = [...localLogs];
    for (const s of serverLogs) {
      const key = (s.timestamp || '') + '|' + (s.user_question || '').slice(0, 60);
      if (!seen.has(key)) { seen.add(key); merged.push(s); }
    }
    return merged;
  },

  // ── GET TIMELINE DATA ────────────────────────────────────
  async getTimelineData(profileId, days = 30) {
    const logs = await this.getEvalLogs(profileId, { days });
    return this._aggregateTimeline(logs);
  },

  async getAllTimelineData(days = 30) {
    const logs = await this.getAllEvalLogs(days);
    return this._aggregateTimeline(logs);
  },

  _aggregateTimeline(logs) {
    const buckets = {};
    logs.forEach(log => {
      const day = (log.timestamp || '').slice(0, 10);
      if (!day) return;
      if (!buckets[day]) buckets[day] = { faith: [], acc: [], count: 0 };
      buckets[day].faith.push(log.faithfulness_score || 0);
      if (log.accuracy_score != null) buckets[day].acc.push(log.accuracy_score);
      buckets[day].count++;
    });
    return Object.keys(buckets).sort().map(day => {
      const b = buckets[day];
      const avg = arr => arr.length ? Math.round(arr.reduce((a, c) => a + c, 0) / arr.length) : null;
      return { date: day, faithfulness: avg(b.faith), accuracy: avg(b.acc), count: b.count };
    });
  },

  // ── GET STATS ────────────────────────────────────────────
  async getStats(profileId) {
    const logs = await this.getEvalLogs(profileId, { days: 9999 });
    return this._computeStats(logs);
  },

  async getAllStats() {
    const logs = await this.getAllEvalLogs(9999);
    return this._computeStats(logs);
  },

  _computeStats(logs) {
    if (!logs.length) return { avgFaithfulness: 0, avgAccuracy: 0, totalEvals: 0, tier1Count: 0, tier2Count: 0, uncoveredCount: 0 };
    const tier1 = logs.filter(l => l.match_tier === 1);
    const tier2 = logs.filter(l => l.match_tier === 2);
    const avg = (arr, key) => arr.length ? Math.round(arr.reduce((a, c) => a + (c[key] || 0), 0) / arr.length) : 0;
    return {
      avgFaithfulness: avg(logs, 'faithfulness_score'),
      avgAccuracy: tier1.length ? avg(tier1, 'accuracy_score') : 0,
      totalEvals: logs.length,
      tier1Count: tier1.length,
      tier2Count: tier2.length,
      uncoveredCount: tier2.filter(l => l.question_type === 'uncovered').length,
    };
  },

  // ── GET UNCOVERED QUESTIONS (Tier 2, for retraining queue) ──
  async getUncoveredQuestions(profileId) {
    const logs = await this.getEvalLogs(profileId, { days: 9999, matchTier: 2 });
    const seen = new Map();
    logs.forEach(l => {
      const key = (l.user_question || '').slice(0, 80).toLowerCase();
      if (!key) return;
      if (!seen.has(key)) seen.set(key, { question: l.user_question, count: 1, lastSeen: l.timestamp });
      else { const v = seen.get(key); v.count++; v.lastSeen = l.timestamp; }
    });
    return Array.from(seen.values()).sort((a, b) => b.count - a.count);
  },

  // ── GET ALL UNCOVERED (for Orchestrator admin) ──────────
  async getAllUncoveredQuestions() {
    const logs = await this.getAllEvalLogs(9999);
    const tier2 = logs.filter(l => l.match_tier === 2);
    const byProfile = {};
    tier2.forEach(l => {
      const pid = l.profile_id || 'unknown';
      if (!byProfile[pid]) byProfile[pid] = [];
      byProfile[pid].push(l);
    });
    const result = [];
    for (const [pid, pLogs] of Object.entries(byProfile)) {
      const seen = new Map();
      pLogs.forEach(l => {
        const key = (l.user_question || '').slice(0, 80).toLowerCase();
        if (!key) return;
        if (!seen.has(key)) seen.set(key, { question: l.user_question, count: 1, lastSeen: l.timestamp });
        else { const v = seen.get(key); v.count++; v.lastSeen = l.timestamp; }
      });
      const qs = Array.from(seen.values()).sort((a, b) => b.count - a.count).slice(0, 5);
      if (qs.length) result.push({ profileId: pid, questions: qs });
    }
    return result;
  },

  // ── GET RECENT EVALS ─────────────────────────────────────
  async getRecentEvals(profileId, limit = 10) {
    const logs = await this.getEvalLogs(profileId, { days: 9999 });
    return logs.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || '')).slice(0, limit);
  },

  async getAllRecentEvals(limit = 20) {
    const logs = await this.getAllEvalLogs(9999);
    return logs.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || '')).slice(0, limit);
  },

  // ── SAVE GOLD STANDARD (dual-write) ─────────────────────
  async saveGoldStandard(profileId, qaPairs) {
    // Always save to IndexedDB
    await this.init();
    try {
      const tx = this.db.transaction('gold_standard_qa', 'readwrite');
      const store = tx.objectStore('gold_standard_qa');
      const idx = store.index('profile_id');
      idx.openCursor(IDBKeyRange.only(profileId)).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
        else { qaPairs.forEach(qa => store.add({ ...qa, profile_id: profileId, created_at: new Date().toISOString() })); }
      };
    } catch (e) { console.warn('[EvalStore] IndexedDB gold standard save failed:', e.message); }

    // Dual-write to Supabase if active
    if (this._isSupabase()) {
      try {
        // Delete existing gold standard for this profile
        await fetch(this._supabaseUrl() + '/gold_standard_qa?profile_id=eq.' + encodeURIComponent(profileId), {
          method: 'DELETE',
          headers: this._supabaseHeaders(),
        });
        // Insert new pairs
        if (qaPairs.length) {
          const rows = qaPairs.map(qa => ({
            profile_id: profileId,
            question: qa.question,
            answer: qa.answer,
            question_type: qa.question_type || 'factual',
            evidence_quote: qa.evidence_quote || null,
            chunk_index: qa.chunk_index || 0,
          }));
          await fetch(this._supabaseUrl() + '/gold_standard_qa', {
            method: 'POST',
            headers: { ...this._supabaseHeaders(), 'Prefer': 'return=minimal' },
            body: JSON.stringify(rows),
          });
        }
      } catch (e) { console.warn('[EvalStore] Supabase gold standard sync failed:', e.message); }
    }

    return { success: true, count: qaPairs.length };
  },

  // ── GET GOLD STANDARD (prefer Supabase) ──────────────────
  async getGoldStandard(profileId) {
    // Try Supabase first
    if (this._isSupabase()) {
      try {
        const qs = `profile_id=eq.${encodeURIComponent(profileId)}&order=chunk_index.asc&limit=5000`;
        const r = await fetch(this._supabaseUrl() + '/gold_standard_qa?' + qs, { headers: this._supabaseHeaders() });
        if (r.ok) {
          const rows = await r.json();
          if (rows) return rows.map(r => ({
            question: r.question,
            answer: r.answer,
            question_type: r.question_type,
            evidence_quote: r.evidence_quote,
            chunk_index: r.chunk_index,
            profile_id: r.profile_id,
          }));
        }
      } catch (e) { console.warn('[EvalStore] Supabase gold standard read failed:', e.message); }
    }

    // Fall back to IndexedDB
    await this.init();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('gold_standard_qa', 'readonly');
      const idx = tx.objectStore('gold_standard_qa').index('profile_id');
      const results = [];
      idx.openCursor(IDBKeyRange.only(profileId)).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) { results.push(cursor.value); cursor.continue(); }
        else resolve(results);
      };
      idx.onerror = () => reject(idx.error);
    });
  },

  // ── GET ALL PROFILE IDS (for Orchestrator admin) ────────
  async getAllProfileIds() {
    if (this._isSupabase()) {
      try {
        const qs = 'select=profile_id';
        const r = await fetch(this._supabaseUrl() + '/eval_logs?' + qs, { headers: this._supabaseHeaders() });
        if (r.ok) {
          const rows = await r.json();
          return [...new Set(rows.map(r => r.profile_id))];
        }
      } catch (e) { console.warn('[EvalStore] Supabase getProfileIds failed:', e.message); }
    }

    // Fall back to IndexedDB
    await this.init();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('evaluation_logs', 'readonly');
      const store = tx.objectStore('evaluation_logs');
      const idx = store.index('profile_id');
      const ids = new Set();
      idx.openKeyCursor().onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) { ids.add(cursor.key); cursor.continue(); }
        else resolve(Array.from(ids));
      };
    });
  },

  // ── CLEAR OLD LOGS (housekeeping) ───────────────────────
  async clearOldLogs(daysToKeep = 90) {
    const cutoff = new Date(Date.now() - daysToKeep * 86400000).toISOString();

    // IndexedDB cleanup
    await this.init();
    try {
      const tx = this.db.transaction('evaluation_logs', 'readwrite');
      const idx = tx.objectStore('evaluation_logs').index('timestamp');
      idx.openCursor(IDBKeyRange.upperBound(cutoff)).onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
    } catch (e) { console.warn('[EvalStore] IndexedDB cleanup failed:', e.message); }

    // Supabase cleanup
    if (this._isSupabase()) {
      try {
        await fetch(this._supabaseUrl() + '/eval_logs?timestamp=lt.' + cutoff, {
          method: 'DELETE',
          headers: this._supabaseHeaders(),
        });
      } catch (e) { console.warn('[EvalStore] Supabase cleanup failed:', e.message); }
    }
  },

  // ── CHECK STORAGE MODE (for UI display) ─────────────────
  getStorageMode() {
    return this._isSupabase() ? 'supabase' : 'local';
  },

  // ── ADD RLHF FEEDBACK (dual-write reward/penalty signal) ─
  // signal: +1 = thumbs up (reward), -1 = thumbs down (penalty)
  // correction_text: optional user-typed correction for negative signals
  async addRlhfFeedback({ profile_id, session_id, question, slm_answer, signal, correction_text = null }) {
    await this.init();
    const entry = {
      profile_id,
      session_id: session_id || null,
      question,
      slm_answer,
      signal,
      correction_text,
      promoted_to_gold: false,
      created_at: new Date().toISOString(),
    };

    // Always write to IndexedDB first (local-first)
    try {
      const tx = this.db.transaction('rlhf_feedback', 'readwrite');
      tx.objectStore('rlhf_feedback').add(entry);
    } catch (e) { console.warn('[EvalStore] RLHF IndexedDB write failed:', e.message); }

    // Dual-write to Supabase if configured
    if (this._isSupabase()) {
      try {
        await fetch(this._supabaseUrl() + '/rlhf_feedback', {
          method: 'POST',
          headers: { ...this._supabaseHeaders(), 'Prefer': 'return=minimal' },
          body: JSON.stringify(entry),
        });
      } catch (e) { console.warn('[EvalStore] RLHF Supabase sync failed:', e.message); }
    }

    // Also POST to local Electron server for disk persistence
    try {
      await fetch('/api/save-rlhf-feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry),
      });
    } catch (e) { /* server may not be running in web-only mode */ }
  },

  // ── GET RLHF STATS (aggregated per profile for dashboard) ─
  // Returns: { total, thumbsUp, thumbsDown, satisfactionRate, corrections[] }
  async getRlhfStats(profile_id) {
    await this.init();
    // Guard: undefined/null profile ids are not valid IndexedDB keys and
    // would reject the promise, aborting any caller loop (e.g. Network Analytics)
    if (profile_id === undefined || profile_id === null || profile_id === '') {
      return { total: 0, thumbsUp: 0, thumbsDown: 0, satisfactionRate: null, corrections: [] };
    }

    // Try server first (has merged local + Supabase data)
    try {
      const res = await fetch('/api/get-rlhf-stats?profile_id=' + encodeURIComponent(profile_id));
      if (res.ok) return await res.json();
    } catch (e) { /* fall through to IndexedDB */ }

    // Fall back to IndexedDB
    return new Promise((resolve) => {
      const tx = this.db.transaction('rlhf_feedback', 'readonly');
      const req = tx.objectStore('rlhf_feedback').index('profile_id').getAll(profile_id);
      req.onsuccess = () => {
        const all = req.result || [];
        const thumbsUp = all.filter(r => r.signal === 1).length;
        const thumbsDown = all.filter(r => r.signal === -1).length;
        const total = all.length;
        resolve({
          total,
          thumbsUp,
          thumbsDown,
          satisfactionRate: total > 0 ? Math.round((thumbsUp / total) * 100) : null,
          corrections: all.filter(r => r.signal === -1 && r.correction_text && !r.promoted_to_gold),
        });
      };
      req.onerror = () => resolve({ total: 0, thumbsUp: 0, thumbsDown: 0, satisfactionRate: null, corrections: [] });
    });
  },

  // ── GET RLHF CORRECTIONS (pending negative signals for admin) ─
  async getRlhfCorrections(profile_id) {
    await this.init();
    return new Promise((resolve) => {
      const tx = this.db.transaction('rlhf_feedback', 'readonly');
      const req = tx.objectStore('rlhf_feedback').index('profile_id').getAll(profile_id);
      req.onsuccess = () => {
        const corrections = (req.result || [])
          .filter(r => r.signal === -1 && r.correction_text && !r.promoted_to_gold)
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        resolve(corrections);
      };
      req.onerror = () => resolve([]);
    });
  },
};

window.EvalStore = EvalStore;
