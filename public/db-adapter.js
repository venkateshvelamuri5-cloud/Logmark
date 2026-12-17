/**
 * ═══════════════════════════════════════════════════════════
 *  LOGMARK — Database Adapter Layer  v1.0
 *  Plug-and-play: swap DB without touching app code.
 *
 *  HOW TO SWITCH:
 *    In config.js set:  DB_ADAPTER = 'gsheets'     (default demo)
 *                       DB_ADAPTER = 'supabase'
 *                       DB_ADAPTER = 'airtable'
 *                       DB_ADAPTER = 'rest'         (any REST API)
 *                       DB_ADAPTER = 'local'        (localStorage only)
 * ═══════════════════════════════════════════════════════════
 */

// ── UNIFIED CONFIG ───────────────────────────────────────
const SLM_CONFIG = {
  // ── Active adapter ──
  DB_ADAPTER: 'supabase',    // 'gsheets' | 'supabase' | 'airtable' | 'rest' | 'local'

  // ── Google Sheets (demo default) ──
  GAS_URL: '',

  // ── Supabase — Community shared project (enterprise users override in Setup) ──
  SUPABASE_URL: 'https://myhsbrmzdtuqhwfzglgc.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im15aHNicm16ZHR1cWh3ZnpnbGdjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAyMjY0MzEsImV4cCI6MjA5NTgwMjQzMX0.xaehat-TpMuQZrgv1FJMrkg3QIWYk85C4_3-YObW6Rg',

  // ── Airtable (no-code option) ──
  // DB_ADAPTER: 'airtable',
  // AIRTABLE_TOKEN: 'your-personal-access-token',
  // AIRTABLE_BASE: 'appXXXXXXXXXXXXXX',

  // ── Generic REST API ──
  // DB_ADAPTER: 'rest',
  // REST_BASE_URL: 'https://api.yourcompany.com/slmforge',
  // REST_API_KEY: 'your-api-key',

  // ── Super Admins — REMOVED (security hardening) ──
  // Client-side hardcoded admin credentials have been removed.
  // Admin login is verified server-side via /api/auth/login
  // (bcrypt hashes in appData, HMAC-signed session tokens).

  // App version
  VERSION: '4.0.0',
};

// ═══════════════════════════════════════════════════════════
//  ADAPTER INTERFACE
//  All adapters implement: login, register, getProfiles,
//  publishProfile, assignProfile, getLicenses, grantLicense,
//  revokeLicense, getPending, approvePending, write
// ═══════════════════════════════════════════════════════════

class DBAdapter {
  // Override in subclass
  async login(email, passHash, app)      { throw new Error('Not implemented'); }
  async register(email, passHash, name, org) { throw new Error('Not implemented'); }
  async getProfiles(email, role)         { throw new Error('Not implemented'); }
  async publishProfile(profile)          { throw new Error('Not implemented'); }
  async assignProfile(profileId, emails) { throw new Error('Not implemented'); }
  async getLicenses()                    { throw new Error('Not implemented'); }
  async grantLicense(data)               { throw new Error('Not implemented'); }
  async revokeLicense(email)             { throw new Error('Not implemented'); }
  async getPending()                     { throw new Error('Not implemented'); }
  async approvePending(email, role, appAccess) { throw new Error('Not implemented'); }
  async write(collection, data)          { throw new Error('Not implemented'); }
  async saveChunks(profileId, chunks, version) { throw new Error('Not implemented'); }
  async getChunks(profileId)                    { throw new Error('Not implemented'); }
}

// ═══════════════════════════════════════════════════════════
//  GOOGLE SHEETS ADAPTER (default — demo ready)
// ═══════════════════════════════════════════════════════════
class GoogleSheetsAdapter extends DBAdapter {
  constructor(gasUrl) {
    super();
    this.url = gasUrl;
  }

  async _get(params) {
    try {
      const r = await fetch(this.url + '?' + new URLSearchParams(params), { mode: 'cors' });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[GSheets GET]', e.message); }
    return null;
  }

  async _post(payload) {
    try {
      const r = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (r.ok) return r.json();
    } catch(e) {
      // Fallback no-cors fire-and-forget
      try { await fetch(this.url, { method:'POST', mode:'no-cors', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) }); } catch(e2) {}
    }
    return null;
  }

  async login(email, passHash, app) {
    return this._get({ action:'login', email, password:passHash, app });
  }

  async register(email, passHash, name, org) {
    return this._post({ action:'register', email, password:passHash, name, org });
  }

  async getProfiles(email, role) {
    return this._get({ action:'getProfiles', email, role });
  }

  async publishProfile(profile) {
    return this._post({ action:'publishProfile', ...profile });
  }

  async assignProfile(profileId, emails, assignedBy) {
    return this._post({ action:'assignProfile', profileId, userEmails: emails, assignedBy });
  }

  async getLicenses(requester) {
    return this._get({ action:'getLicenses', requester });
  }

  async grantLicense(data) {
    return this._post({ action:'grantLicense', ...data });
  }

  async revokeLicense(email, revokedBy) {
    return this._post({ action:'revokeLicense', email, revokedBy });
  }

  async getPending() {
    return this._get({ action:'getPending' });
  }

  async approvePending(email, role, appAccess, approvedBy) {
    return this._post({ action:'approvePending', email, role, appAccess, approvedBy });
  }

  async write(collection, data) {
    return this._post({ action:'write', sheet: collection, row: data });
  }

  async saveChunks(profileId, chunks, version) {
    return this._post({ action:'saveChunks', profileId, chunks, version });
  }

  async getChunks(profileId) {
    return this._get({ action:'getChunks', profileId });
  }
}

// ═══════════════════════════════════════════════════════════
//  SUPABASE ADAPTER (enterprise PostgreSQL)
// ═══════════════════════════════════════════════════════════
function sanitizePII(val) {
  if (typeof val !== 'string') return val;
  return val
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:\d[ -]*?){13,16}\b/g, '[REDACTED_CARD]')
    .replace(/\+?\d{1,4}?[-.\s]?\(?\d{1,3}?\)?[-.\s]?\d{1,4}[-.\s]?\d{1,4}[-.\s]?\d{1,9}/g, '[REDACTED_PHONE]');
}

class SupabaseAdapter extends DBAdapter {
  constructor(url, key) {
    super();
    this.url = url;
    this.key = key;
    this.headers = {
      'Content-Type': 'application/json',
      'apikey': key,
      'Authorization': 'Bearer ' + key,
    };
  }

  async _query(table, params = {}) {
    try {
      const qs = Object.entries(params).map(([k,v])=>`${k}=${encodeURIComponent(v)}`).join('&');
      const r = await fetch(`${this.url}/rest/v1/${table}?${qs}`, { headers: this.headers });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[Supabase]', e.message); }
    return null;
  }

  async _upsert(table, data) {
    if (data && typeof data === 'object') {
      for (const k in data) {
        const lk = k.toLowerCase();
        const exempt = ['email', 'password_hash', 'id', 'profile_id', 'created_at', 'last_login', 'registered_at', 'published_at', 'granted_at', 'expires_at', 'version', 'avatar', 'avatar_url', 'assigned_at', 'reviewed_at', 'timestamp', 'created_by', 'granted_by', 'assigned_by', 'reviewed_by', 'app_access'];
        const isExempt = exempt.includes(lk) || lk.endsWith('_id') || lk.endsWith('_at') || lk.endsWith('_json');
        if (typeof data[k] === 'string' && !isExempt) {
          data[k] = sanitizePII(data[k]);
        }
      }
    }
    try {
      const r = await fetch(`${this.url}/rest/v1/${table}`, {
        method: 'POST',
        headers: { ...this.headers, 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify(data),
      });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[Supabase upsert]', e.message); }
    return null;
  }

  async login(email, password, app) {
    const rows = await this._query('users', { email: `eq.${email}` });
    if (!rows?.length) return { success:false, error:'No account found.' };
    const user = rows[0];
    let isCorrect = false;
    let needsUpgrade = false;
    if (user.password_hash.startsWith('$2b$') || user.password_hash.startsWith('$2a$')) {
      if (typeof bcrypt !== 'undefined') {
        isCorrect = bcrypt.compareSync(password, user.password_hash);
      } else {
        isCorrect = user.password_hash === btoa(password);
      }
    } else {
      isCorrect = user.password_hash === btoa(password);
      if (isCorrect) needsUpgrade = true;
    }
    if (!isCorrect) return { success:false, error:'Incorrect password.' };
    if (needsUpgrade && typeof bcrypt !== 'undefined') {
      try {
        const newHash = bcrypt.hashSync(password, 10);
        await fetch(`${this.url}/rest/v1/users?email=eq.${email}`, { method:'PATCH', headers:this.headers, body: JSON.stringify({ password_hash: newHash }) });
        console.log('[Auth] Password auto-upgraded to bcrypt for:', email);
      } catch(e) { console.warn('[Auth Upgrade Err]', e.message); }
    }
    // Check license
    const lic = await this._query('licenses', { email: `eq.${email}`, status: 'eq.active' });
    const license = lic && lic.length ? lic[0] : { role: 'developer' };
    const accessList = ['forge', 'studio', 'hitl'];
    if (!accessList.includes(app) && app !== 'forge') return { success:false, error:`No ${app} access.` };
    // Update last login
    await fetch(`${this.url}/rest/v1/users?email=eq.${email}`, { method:'PATCH', headers:this.headers, body: JSON.stringify({ last_login: new Date().toISOString() }) });
    return { success:true, name:user.name, org:user.org, role:license.role || user.role || 'developer', appAccess: accessList };
  }

  async register(email, password, name, org) {
    const exists = await this._query('users', { email: `eq.${email}` });
    if (exists?.length) return { success:false, error:'Account already exists.' };
    const hash = typeof bcrypt !== 'undefined' ? bcrypt.hashSync(password, 10) : btoa(password);
    await this._upsert('users', { email, name, org, password_hash:hash, role:'user', created_at: new Date().toISOString() });
    await this._upsert('pending_registrations', { email, name, org, registered_at: new Date().toISOString(), status:'pending' });
    return { success:true, pending:true };
  }

  async deleteAccount(email) {
    try {
      const cleanEmail = email.toLowerCase().trim();
      await fetch(`${this.url}/rest/v1/users?email=eq.${encodeURIComponent(cleanEmail)}`, { method: 'DELETE', headers: this.headers });
      await fetch(`${this.url}/rest/v1/licenses?email=eq.${encodeURIComponent(cleanEmail)}`, { method: 'DELETE', headers: this.headers });
      await fetch(`${this.url}/rest/v1/pending_registrations?email=eq.${encodeURIComponent(cleanEmail)}`, { method: 'DELETE', headers: this.headers });
      return { success: true };
    } catch(e) {
      console.error('[deleteAccount failed]:', e.message);
      return { success: false, error: e.message };
    }
  }

  async getProfiles(email, role) {
    const rows = await this._query('slm_profiles', { status: 'eq.published' }) || [];
    const dbMapped = rows.map(p => {
      let meta = {};
      if (p.avatar && p.avatar.startsWith('{')) {
        try { meta = JSON.parse(p.avatar); } catch(e) {}
      }
      return {
        id: p.id,
        name: p.name,
        desc: meta.desc || p.desc || '',
        category: meta.category || p.category || (p.id.includes('marine') || p.id.includes('voyage') ? 'Marine Operations' : 'Document Analysis'),
        task: meta.task || p.task || 'Answering queries',
        role: meta.role || p.role || 'Assistant',
        criteria: meta.criteria || p.criteria || '',
        format: meta.format || p.format || '',
        scale: meta.scale || p.scale || '',
        examples: meta.examples || p.examples || [],
        modelKey: meta.modelKey || meta.model_key || p.model_key || p.modelKey || 'qwen-1.5b-chat',
        systemPrompt: p.system_prompt || p.systemPrompt || '',
        developerEmail: meta.developerEmail || meta.developer_email || p.developer_email || p.developerEmail || 'admin@slmforge.com',
        icon: meta.icon || p.icon || (p.id.includes('doc') ? '📄' : (p.id.includes('policy') ? '📋' : (p.id.includes('risk') ? '🛳️' : '⚓'))),
        version: p.version || '1.0.0',
        activeVersion: meta.activeVersion || meta.active_version || p.active_version || p.activeVersion || '1.0.0',
        params: meta.params || p.params || {},
        strictMode: meta.strictMode !== undefined ? meta.strictMode : (meta.strict_mode !== undefined ? meta.strict_mode : (p.strict_mode || p.strictMode || false)),
        personas: Array.isArray(meta.personas) ? meta.personas : undefined,
        defaultPersonaId: meta.defaultPersonaId || '',
        allowPersonaSwitch: !!meta.allowPersonaSwitch,
        disableUserPersonas: !!meta.disableUserPersonas,
        dependencies: Array.isArray(meta.dependencies) ? meta.dependencies : [],
        status: p.status || 'published',
        published_at: p.published_at || ''
      };
    });

    // Get client-side community profiles
    const community = typeof COMMUNITY_PROFILES !== 'undefined' ? COMMUNITY_PROFILES : [];

    // Combine lists (DB records override community defaults if they share the same ID)
    const combinedMap = {};
    community.forEach(p => {
      combinedMap[p.id] = { ...p, status: 'published' };
    });
    dbMapped.forEach(p => {
      combinedMap[p.id] = p;
    });

    const mapped = Object.values(combinedMap);

    // Community profiles are public for all users
    const publicIds = new Set(community.map(p => p.id));
    publicIds.add('hr-policy-adapter');
    publicIds.add('marine-risk-writer');
    publicIds.add('sea-voyage-safety');

    return { profiles: mapped };
  }

  async publishProfile(profile) {
    const meta = {
      desc: profile.desc || '',
      category: profile.category || '',
      task: profile.task || '',
      role: profile.role || '',
      criteria: profile.criteria || '',
      format: profile.format || '',
      scale: profile.scale || '',
      examples: Array.isArray(profile.examples) ? profile.examples : [],
      modelKey: profile.modelKey || profile.model_key || 'qwen-1.5b-chat',
      developerEmail: profile.developerEmail || profile.developer_email || 'admin@slmforge.com',
      icon: profile.icon || '🤖',
      activeVersion: profile.activeVersion || profile.active_version || profile.version || '1.0.0',
      params: profile.params || {},
      strictMode: !!(profile.strictMode || profile.strict_mode),
      dependencies: Array.isArray(profile.dependencies) ? profile.dependencies : [],
      widgetEnabled: profile.widgetEnabled !== undefined ? profile.widgetEnabled : true,
      widgetWebhookUrl: profile.widgetWebhookUrl || '',
      widgetFormsJson: profile.widgetFormsJson || '[]',
      personas: Array.isArray(profile.personas) ? profile.personas : [],
      defaultPersonaId: profile.defaultPersonaId || '',
      allowPersonaSwitch: !!profile.allowPersonaSwitch,
      disableUserPersonas: !!profile.disableUserPersonas
    };
    const record = {
      id: profile.id,
      name: profile.name || 'Unnamed SLM',
      version: String(profile.version || '1.0.0'),
      status: 'published',
      published_at: new Date().toISOString(),
      system_prompt: profile.systemPrompt || profile.system_prompt || '',
      avatar: JSON.stringify(meta),
      kb_chunks_count: profile.kbChunksCount || profile.kb_chunks_count || 0
    };
    await this._upsert('slm_profiles', record);
    return { success:true };
  }

  async getLicenses() {
    const licenses = await this._query('licenses') || [];
    const users = await this._query('users') || [];
    const userMap = {};
    users.forEach(u => {
      userMap[u.email.toLowerCase()] = u;
    });
    return {
      licenses: licenses.map(l => {
        const u = userMap[l.email.toLowerCase()] || {};
        let hasCloudAccess = false;
        let notes = l.notes || '';
        if (notes.startsWith('[gcp_access:')) {
          const match = notes.match(/^\[gcp_access:(true|false)\](.*)/s);
          if (match) {
            hasCloudAccess = match[1] === 'true';
            notes = match[2];
          }
        }
        return {
          email: l.email,
          name: u.name || '',
          role: u.role || 'user',
          status: l.status || 'active',
          appAccess: (l.app_access || 'forge').split(','),
          grantedBy: l.granted_by || '',
          grantedAt: l.granted_at || '',
          expiresAt: '',
          hasCloudAccess,
          notes
        };
      })
    };
  }

  async grantLicense(data) {
    const access = Array.isArray(data.appAccess) ? data.appAccess.join(',') : (data.appAccess || data.app_access || 'forge');
    const notesStr = `[gcp_access:${!!data.hasCloudAccess}]${data.notes || ''}`;
    const record = {
      email: data.email,
      app_access: access,
      status: 'active',
      granted_by: data.grantedBy || data.granted_by || 'admin',
      granted_at: new Date().toISOString(),
      notes: notesStr
    };
    await this._upsert('licenses', record);
    return { success:true };
  }

  async revokeLicense(email) {
    await fetch(`${this.url}/rest/v1/licenses?email=eq.${email}`, { method:'PATCH', headers:this.headers, body: JSON.stringify({ status:'revoked' }) });
    return { success:true };
  }

  async getPending() {
    const rows = await this._query('pending_registrations', { status: 'eq.pending' });
    return { pending: rows || [] };
  }

  async approvePending(email, role, appAccess, approvedBy) {
    await fetch(`${this.url}/rest/v1/pending_registrations?email=eq.${encodeURIComponent(email)}`, {
      method: 'PATCH',
      headers: this.headers,
      body: JSON.stringify({ status: 'approved' })
    });
    await fetch(`${this.url}/rest/v1/users?email=eq.${encodeURIComponent(email)}`, {
      method: 'PATCH',
      headers: this.headers,
      body: JSON.stringify({ role })
    });
    await this.grantLicense({ email, appAccess, grantedBy: approvedBy });
    return { success: true };
  }

  async write(collection, data) {
    await this._upsert(collection, Array.isArray(data) ? Object.fromEntries(data.map((v,i)=>['col'+i,v])) : data);
    return { success:true };
  }

  async saveChunks(profileId, chunks, version) {
    try {
      const rows = await this._query('slm_profiles', { id: `eq.${profileId}` });
      if (!rows || rows.length === 0) return { success: false, error: 'Profile not found' };
      
      const p = rows[0];
      let meta = {};
      if (p.avatar && p.avatar.startsWith('{')) {
        try { meta = JSON.parse(p.avatar); } catch(e) {}
      }
      
      meta.kbChunks = chunks;
      
      const record = {
        ...p,
        id: profileId,
        avatar: JSON.stringify(meta),
        version: String(version),
        kb_chunks_count: chunks.length
      };
      
      await this._upsert('slm_profiles', record);
      return { success: true };
    } catch(e) {
      console.error('[Supabase saveChunks error]:', e.message);
      return { success: false, error: e.message };
    }
  }

  async getChunks(profileId) {
    try {
      const rows = await this._query('slm_profiles', { id: `eq.${profileId}` });
      if (!rows || rows.length === 0) return { chunks: [] };
      const p = rows[0];
      let meta = {};
      if (p.avatar && p.avatar.startsWith('{')) {
        try { meta = JSON.parse(p.avatar); } catch(e) {}
      }
      return { chunks: meta.kbChunks || [] };
    } catch(e) {
      console.error('[Supabase getChunks error]:', e.message);
      return { chunks: [] };
    }
  }
}

// ═══════════════════════════════════════════════════════════
//  AIRTABLE ADAPTER
// ═══════════════════════════════════════════════════════════
class AirtableAdapter extends DBAdapter {
  constructor(token, baseId) {
    super();
    this.token  = token;
    this.baseId = baseId;
    this.url    = `https://api.airtable.com/v0/${baseId}`;
    this.headers = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
  }

  async _list(table, filter = '') {
    try {
      const qs = filter ? '?filterByFormula='+encodeURIComponent(filter) : '';
      const r = await fetch(`${this.url}/${encodeURIComponent(table)}${qs}`, { headers: this.headers });
      if (r.ok) { const d = await r.json(); return d.records.map(rec => rec.fields); }
    } catch(e) { console.warn('[Airtable]', e.message); }
    return [];
  }

  async _create(table, fields) {
    try {
      const r = await fetch(`${this.url}/${encodeURIComponent(table)}`, {
        method: 'POST', headers: this.headers, body: JSON.stringify({ fields }),
      });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[Airtable create]', e.message); }
    return null;
  }

  async login(email, passHash, app) {
    const rows = await this._list('Users', `{email}='${email}'`);
    if (!rows.length) return { success:false, error:'No account found.' };
    const user = rows[0];
    if (user.password_hash !== passHash) return { success:false, error:'Incorrect password.' };
    const lic = await this._list('Licenses', `AND({email}='${email}',{status}='active')`);
    if (!lic.length) return { success:false, error:'No active license.' };
    return { success:true, name:user.name, org:user.org||'', role:user.role||'user', appAccess:(lic[0].app_access||'forge').split(',') };
  }

  async register(email, passHash, name, org) {
    await this._create('Users', { email, name, org, password_hash:passHash, role:'user', created_at: new Date().toISOString() });
    await this._create('Pending_Registrations', { email, name, org, registered_at: new Date().toISOString(), status:'pending' });
    return { success:true, pending:true };
  }

  async getProfiles(email, role) {
    const rows = await this._list('SLM_Profiles', `{status}='published'`);
    if (role === 'admin') return { profiles: rows };
    const ac = await this._list('Access_Control', `{user_email}='${email}'`);
    const ids = new Set(ac.map(r=>r.profile_id));
    return { profiles: rows.filter(p=>ids.has(p.id) || p.isPublic !== false) };
  }

  async write(collection, data) {
    if (Array.isArray(data)) {
      const fields = {};
      data.forEach((v,i)=>{ fields['col'+i]=String(v); });
      await this._create(collection, fields);
    } else {
      await this._create(collection, data);
    }
    return { success:true };
  }

  async getLicenses() {
    const rows = await this._list('Licenses');
    return { licenses:rows };
  }
}

// ═══════════════════════════════════════════════════════════
//  LOCAL STORAGE ADAPTER (offline / dev mode)
// ═══════════════════════════════════════════════════════════
class LocalAdapter extends DBAdapter {
  _get(key, def=[]) { try { return JSON.parse(localStorage.getItem('slmf_'+key)||JSON.stringify(def)); } catch(e){return def;} }
  _set(key, val) { try { localStorage.setItem('slmf_'+key, JSON.stringify(val)); } catch(e){} }

  async login(email, passHash, app) {
    const users = this._get('users', []);
    const user  = users.find(u => u.email.toLowerCase() === email.toLowerCase());
    if (!user) return { success:false, error:'No account found.' };
    if (user.password_hash !== passHash) return { success:false, error:'Incorrect password.' };
    return { success:true, name:user.name, org:user.org||'', role:user.role||'user', appAccess:user.appAccess||['forge'] };
  }

  async register(email, passHash, name, org) {
    const users = this._get('users', []);
    if (users.find(u=>u.email===email)) return { success:false, error:'Account exists.' };
    users.push({ email, password_hash:passHash, name, org, role:'user', createdAt:new Date().toISOString() });
    this._set('users', users);
    const pending = this._get('pending', []);
    pending.push({ email, name, org, registeredAt:new Date().toISOString(), status:'pending' });
    this._set('pending', pending);
    return { success:true, pending:true };
  }

  async getProfiles(email, role) {
    const profiles = this._get('published_profiles', []);
    if (role === 'admin') return { profiles };
    const ac = this._get('access_control', []);
    const ids = new Set(ac.filter(r=>r.email===email).map(r=>r.profileId));
    return { profiles: profiles.filter(p=>ids.has(p.id) || p.isPublic !== false) };
  }

  async publishProfile(profile) {
    const profiles = this._get('published_profiles', []);
    const idx = profiles.findIndex(p=>p.id===profile.id);
    if (idx>=0) profiles[idx]=profile; else profiles.push(profile);
    this._set('published_profiles', profiles);
    return { success:true };
  }

  async getLicenses() { return { licenses: this._get('licenses',[]) }; }

  async grantLicense(data) {
    const lic = this._get('licenses',[]);
    const idx = lic.findIndex(l=>l.email===data.email);
    if (idx>=0) lic[idx]=data; else lic.push(data);
    this._set('licenses',lic);
    return { success:true };
  }

  async revokeLicense(email) {
    const lic = this._get('licenses',[]).map(l=>l.email===email?{...l,status:'revoked'}:l);
    this._set('licenses',lic);
    return { success:true };
  }

  async getPending() { return { pending: this._get('pending',[]).filter(p=>p.status==='pending') }; }

  async write(collection, data) {
    const col = this._get('log_'+collection, []);
    col.push({ data, ts: new Date().toISOString() });
    this._set('log_'+collection, col);
    return { success:true };
  }

  async saveChunks(profileId, chunks, version) {
    this._set('chunks_' + profileId, { chunks, version });
    return { success: true };
  }

  async getChunks(profileId) {
    const data = this._get('chunks_' + profileId, null);
    return { chunks: data ? data.chunks : [] };
  }
}

// ═══════════════════════════════════════════════════════════
//  GENERIC REST API ADAPTER
// ═══════════════════════════════════════════════════════════
class RestAPIAdapter extends DBAdapter {
  constructor(baseUrl, apiKey) {
    super();
    this.base = baseUrl.replace(/\/$/, '');
    this.headers = { 'Content-Type':'application/json', 'X-API-Key': apiKey };
  }

  async _get(path, params={}) {
    try {
      const qs = new URLSearchParams(params).toString();
      const r = await fetch(`${this.base}${path}?${qs}`, { headers: this.headers });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[REST GET]', e.message); }
    return null;
  }

  async _post(path, body) {
    try {
      const r = await fetch(`${this.base}${path}`, { method:'POST', headers: this.headers, body: JSON.stringify(body) });
      if (r.ok) return r.json();
    } catch(e) { console.warn('[REST POST]', e.message); }
    return null;
  }

  async login(email, passHash, app)     { return this._post('/auth/login', { email, password:passHash, app }); }
  async register(email, passHash, name, org) { return this._post('/auth/register', { email, password:passHash, name, org }); }
  async getProfiles(email, role)        { return this._get('/profiles', { email, role }); }
  async publishProfile(profile)         { return this._post('/profiles', profile); }
  async getLicenses()                   { return this._get('/licenses'); }
  async grantLicense(data)              { return this._post('/licenses', data); }
  async revokeLicense(email)            { return this._post('/licenses/revoke', { email }); }
  async getPending()                    { return this._get('/registrations/pending'); }
  async approvePending(email, role, appAccess, by) { return this._post('/registrations/approve', { email, role, appAccess, approvedBy:by }); }
  async write(collection, data)         { return this._post('/log/'+collection, { data }); }
  async saveChunks(profileId, chunks, version) { return this._post('/chunks/save', { profileId, chunks, version }); }
  async getChunks(profileId)                    { return this._get('/chunks', { profileId }); }
}

// ═══════════════════════════════════════════════════════════
//  FACTORY — returns the configured adapter
// ═══════════════════════════════════════════════════════════
function createDBAdapter() {
  switch (SLM_CONFIG.DB_ADAPTER) {
    case 'supabase':
      return new SupabaseAdapter(SLM_CONFIG.SUPABASE_URL, SLM_CONFIG.SUPABASE_ANON_KEY);
    case 'airtable':
      return new AirtableAdapter(SLM_CONFIG.AIRTABLE_TOKEN, SLM_CONFIG.AIRTABLE_BASE);
    case 'rest':
      return new RestAPIAdapter(SLM_CONFIG.REST_BASE_URL, SLM_CONFIG.REST_API_KEY);
    case 'local':
      return new LocalAdapter();
    case 'gsheets':
    default:
      return new GoogleSheetsAdapter(SLM_CONFIG.GAS_URL);
  }
}

// ═══════════════════════════════════════════════════════════
//  SUPER ADMIN AUTH — server-side only (security hardening)
// ═══════════════════════════════════════════════════════════
async function checkSuperAdmin(email, pass) {
  try {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: pass })
    });
    if (!r.ok) return null;
    const data = await r.json();
    if (!data || data.success !== true || !data.user) return null;
    if (data.token) localStorage.setItem('slmf_auth_token', data.token);
    return {
      success:    true,
      name:       data.user.name,
      email:      data.user.email,
      role:       'admin',
      org:        '',
      appAccess:  data.user.appAccess || ['forge', 'studio', 'orchestrator'],
      isSuperAdmin: true,
    };
  } catch (e) {
    console.warn('[auth] Server-side admin verification unavailable:', e.message);
    return null;
  }
}

function isSuperAdminEmail(email) {
  return !!email && email.toLowerCase().trim() === 'hello@logmark-ai.com';
}

// Singleton
let db = createDBAdapter();
window.db = db;
  window.checkSuperAdmin = checkSuperAdmin;
  window.isSuperAdminEmail = isSuperAdminEmail;

async function loadDynamicConfig() {
  try {
    const res = await fetch('/get-config').then(r => r.json());
    if (res && res.dbAdapter) {
      SLM_CONFIG.DB_ADAPTER = res.dbAdapter;
      SLM_CONFIG.SUPABASE_URL = res.dbUrl || '';
      SLM_CONFIG.SUPABASE_ANON_KEY = res.dbKey || '';
      
      if (res.dbAdapter === 'airtable') {
        SLM_CONFIG.AIRTABLE_TOKEN = res.dbKey || '';
        SLM_CONFIG.AIRTABLE_BASE = res.dbUrl || '';
      } else if (res.dbAdapter === 'rest') {
        SLM_CONFIG.REST_BASE_URL = res.dbUrl || '';
        SLM_CONFIG.REST_API_KEY = res.dbKey || '';
      }

      window.db = createDBAdapter();
    }
  } catch (e) {
    console.warn('[DBAdapter] Failed to load local dynamic config:', e.message);
  }
}

// Auto-run at boot
loadDynamicConfig();

window.reloadDbAdapter = loadDynamicConfig;
