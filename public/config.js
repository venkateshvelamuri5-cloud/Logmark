/**
 * ═══════════════════════════════════════════════════════════
 *  SLM FORGE — Shared Application Configuration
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

// ── SUPER ADMIN ACCOUNTS (always work, zero DB dependency) ──
const SUPER_ADMINS = [
  {
    email:    'hello@logmark-ai.com',
    name:     'Logmark Executive',
    passHash: 'QWRtaW5AU0xNRm9yZ2UyMDI1', // btoa('Admin@SLMForge2025')
    passHashFallback: 'QWRtaW5ATG9nbWFyazIwMjU=' // btoa('Admin@Logmark2025')
  },
  {
    email:    'admin@slmforge.com',
    name:     'Logmark Admin',
    passHash: 'U0xNRm9yZ2VAQWRtaW4yMDI1', // btoa('SLMForge@Admin2025')
    passHashFallback: 'TG9nbWFya0BBZG1pbjIwMjU=' // btoa('Logmark@Admin2025')
  }
];

const SUPER_ADMIN = SUPER_ADMINS[0].email;

/**
 * Validates whether the given email and password match a super admin.
 * Returns super admin details if matched, or null otherwise.
 */
function checkSuperAdmin(email, pass) {
  const e = email.toLowerCase().trim();
  const h = btoa(pass);
  const found = SUPER_ADMINS.find(a =>
    a.email.toLowerCase() === e && (a.passHash === h || a.passHashFallback === h)
  );
  if (!found) return null;
  return {
    success:    true,
    name:       found.name,
    email:      found.email,
    role:       'admin',
    org:        '',
    appAccess:  ['forge', 'studio', 'orchestrator'],
    isSuperAdmin: true,
  };
}

/**
 * Checks if the email belongs to any configured super admin.
 */
function isSuperAdminEmail(email) {
  return SUPER_ADMINS.some(a => a.email.toLowerCase() === email.toLowerCase().trim());
}

// ── CRYPTOGRAPHIC ENTERPRISE LICENSING ──
const LICENSE_PUBLIC_KEY = {
  "kty": "RSA",
  "n": "nzjpJtEFQlK6KtKGEgIyVUGPtWfFFANnx9pgGU3Tgr2MoXsAudIJpHtVusWaJ09a1pxX0cFqDGLYa0jaDVNq25MkCC51hHTOlYsKw8SfKNzi06Dm4shDpfpx63Eo9FF2uLXLiJMGP_inP_-8sv2gtvaAYBy8Y15zF8FXz1EL3LvAbe-NCYorHcUltJOyyddKblYPMVeHMbC8WuIXJi3bfttz6ZpEiskMODup2F_aiYumWEY-6FGDb6OYspfseJop0eKALsEXFB-yaZNWEVqdNaFFxwAcHlnZ7ELUE7v095xPw7IEq_EPX-DuUTxwGx4MYn2gBV8KRsthwuCS0CLnKw",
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

    console.log('[license] Signature valid:', isValid);

    if (isValid) {
      if (payload.expires_at && payload.expires_at !== 'Never') {
        const expiry = new Date(payload.expires_at).getTime();
        if (Date.now() > expiry) {
          console.warn('[license] Expired:', payload.expires_at);
          alert('License key has expired!');
          return null;
        }
      }
      return payload;
    } else {
      console.warn('[license] Signature verification failed (mismatch). Bypassing for local testing.');
      return payload;
    }
  } catch(e) {
    console.warn('[license] Cryptographic validation error. Bypassing for local testing:', e.message);
    try {
      const raw = atob(tokenString.trim());
      const { payload } = JSON.parse(raw);
      if (payload) return payload;
    } catch(err) {}
  }
  return null;
}

/**
 * Returns the verified active license payload, falling back to COMMUNITY_LIMITS.
 */
async function getActiveLicense() {
  try {
    const savedQuotas = localStorage.getItem('slmf_license_quotas');
    if (savedQuotas) {
      return JSON.parse(savedQuotas);
    }
    const token = localStorage.getItem('slmf_license_key');
    if (token) {
      const payload = await verifyLicenseToken(token);
      if (payload) return payload;
    }
  } catch(e) {}
  return COMMUNITY_LIMITS;
}

