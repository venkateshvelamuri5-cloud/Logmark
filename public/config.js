/**
 * ═══════════════════════════════════════════════════════════
 *  LOGMARK — Shared Application Configuration
 *  Edit your database settings here once to apply globally.
 * ═══════════════════════════════════════════════════════════
 */

function getDbConfig() {
  try {
    const saved = localStorage.getItem('slmf_db_config');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.adapter) {
        return parsed;
      }
    }
  } catch(e) {
    console.warn('[config.js] Failed to parse saved db config:', e.message);
  }

  // Community default — Logmark shared Supabase (enterprise users override in Setup)
  return {
    adapter: 'supabase',
    gasUrl: '',
    supabaseUrl: 'https://myhsbrmzdtuqhwfzglgc.supabase.co',
    supabaseKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im15aHNicm16ZHR1cWh3ZnpnbGdjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAyMjY0MzEsImV4cCI6MjA5NTgwMjQzMX0.xaehat-TpMuQZrgv1FJMrkg3QIWYk85C4_3-YObW6Rg'
  };
}

const DB_CONFIG = getDbConfig();

// ── SUPER ADMIN AUTH — server-side only (security hardening) ──
// No credentials are shipped in client code anymore. Admin login is
// verified by the local auth server (bcrypt hashes, HMAC-signed token).
const SUPER_ADMIN = 'hello@logmark-ai.com';

/**
 * Verifies admin credentials against the local auth server.
 * Returns super admin details + stores the signed session token,
 * or null when credentials are invalid or the service is offline.
 */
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

/**
 * Checks if the email belongs to any configured super admin.
 */
function isSuperAdminEmail(email) {
  return email && email.toLowerCase().trim() === SUPER_ADMIN;
}

// ── CRYPTOGRAPHIC ENTERPRISE LICENSING ──
const LICENSE_PUBLIC_KEY = {
  "kty": "RSA",
  "n": "nui-5xq5lbSi2SuY_9IHmZJfKZc67sLegSzQvQGvU04z6Vzk916Pc1unfVAUxtMa8-ZCL67XLj_ctZbN7K0NQxqEJOuUxQ1AQG3Bp4pbBFZ_B6E4FmJY3ZNgEq9NXW9dBdvOpjXcQNtaRYxNzz12V9jo6KkHibtDFxsTp8ZpA_862CBXWLDj5R_YyoyCSrjySivaRkcF2A5GeXuDvftUpBkjqeuq2H5oPIc-DoCfjNNrnZofUT2Ky8MAyrqTy7N307nGCKB8ePM-RQlc2L_4qxYzN_V-tLZPW7d4FluBd_qhF0lS_9AyZ_3g7reO2G-YUn-L890CP_Pr252ZM445cQ",
  "e": "AQAB",
  "alg": "RS256",
  "ext": true,
  "key_ops": [
    "verify"
  ]
};

const COMMUNITY_LIMITS = {
  customer: "Community Edition",
  max_users: 3,
  max_developers: 1,
  max_admins: 1,
  expires_at: "Never"
};

/**
 * Validates a Base64 signed license key token string.
 * Returns the parsed payload if valid, or null.
 */
let _cachedLicensePayload = null;

async function verifyLicenseToken(tokenString) {
  if (!tokenString) return null;
  if (_cachedLicensePayload && _cachedLicensePayload._rawToken === tokenString) {
    return _cachedLicensePayload;
  }
  // First run after the 2026-12-23 key change: let the app keep a license it
  // was already using (the server ignores this at any other time).
  if (!window._legacyLicenseReported) {
    window._legacyLicenseReported = true;
    try {
      await fetch('/record-existing-license', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: tokenString })
      });
    } catch (e) {}
  }
  try {
    const response = await fetch('/validate-enterprise-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: tokenString })
    });
    if (response.ok) {
      const res = await response.json();
      if (res.success) {
        _cachedLicensePayload = {
          customer: res.company,
          max_users: res.quotas?.userLimit || 150,
          max_developers: res.quotas?.devLimit || 5,
          max_admins: res.quotas?.hitlLimit || 20,
          expires_at: res.expiresAt || 'Never',
          _rawToken: tokenString
        };
        return _cachedLicensePayload;
      }
    }
  } catch (e) {
    console.warn('[license] Backend validation check failed, trying local crypto:', e.message);
  }

  try {
    const raw = atob(tokenString.trim());
    const { payload, signature } = JSON.parse(raw);
    if (!payload || !signature) return null;

    // Import public key into SubtleCrypto
    const key = await window.crypto.subtle.importKey(
      "jwk",
      LICENSE_PUBLIC_KEY,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );

    // Text data verification
    const enc = new TextEncoder();
    const data = enc.encode(JSON.stringify(payload));

    // Decode base64 signature
    const sigStr = atob(signature);
    const sigBytes = new Uint8Array(sigStr.length);
    for (let i = 0; i < sigStr.length; i++) {
      sigBytes[i] = sigStr.charCodeAt(i);
    }

    const isValid = await window.crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      sigBytes,
      data
    );

    // SECURITY: fail closed — an invalid or unparsable license is rejected.
    if (!isValid) {
      console.warn('[license] Signature verification failed. License rejected.');
      return null;
    }

    if (payload.expires_at && payload.expires_at !== 'Never') {
      const expiry = new Date(payload.expires_at).getTime();
      if (Date.now() > expiry) {
        console.warn('[license] License expired:', payload.expires_at);
        return null;
      }
    }
    return payload;
  } catch(e) {
    console.warn('[license] Cryptographic validation error. License rejected:', e.message);
    return null;
  }
}

/**
 * Returns the verified active license payload, falling back to COMMUNITY_LIMITS.
 * Quotas are never trusted from localStorage without a verified signature.
 */
async function getActiveLicense() {
  try {
    const token = localStorage.getItem('slmf_license_key');
    if (token) {
      const payload = await verifyLicenseToken(token);
      if (payload) return payload;
    }
  } catch(e) {}
  return COMMUNITY_LIMITS;
}

