/**
 * ═══════════════════════════════════════════════════════════
 *  LOGMARK — Enterprise Key Generator & License Signer
 *  Run this tool locally on your development machine to:
 *    1. Generate RSA private/public keys
 *    2. Create cryptographically signed license keys for customers
 * ═══════════════════════════════════════════════════════════
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The private key lives outside the repo, in the user's home folder, so it
// can never be committed. LOGMARK_LICENSE_KEY_FILE overrides the location.
const os = require('os');
const PRIVATE_KEY_FILE = process.env.LOGMARK_LICENSE_KEY_FILE ||
  path.join(os.homedir(), '.logmark-license', 'license_private.pem');

function showHelp() {
  console.log(`
Usage:
  node license-tool.js keygen
    Generates a secure RSA keypair for license signing.
    Saves the private key to ~/.logmark-license/license_private.pem (outside the repo).
    Prints the public JWK key to be copied into 'config.js'.

  node license-tool.js sign "<Customer Name>" <users> <developers> <admins> "<Expiry YYYY-MM-DD>"
    Signs a license payload using the private key.
    Generates a Base64 enterprise license key token.
    Example: node license-tool.js sign "Acme Corp" 10 2 1 "2026-12-31"

  node license-tool.js fingerprint <file with one license code per line>
    Prints fingerprints of licenses issued before the key change, to paste
    into LEGACY_LICENSE_FINGERPRINTS in main.js.
`);
}

function generateKeys() {
  console.log('Generating secure 2048-bit RSA keypair...');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem'
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem'
    }
  });

  if (fs.existsSync(PRIVATE_KEY_FILE)) {
    console.error(`❌ A private key already exists at ${PRIVATE_KEY_FILE}. Move it away first if you really want a new one: every license made with it stops working.`);
    process.exit(1);
  }
  // Save private key locally (keep secure, do not commit!)
  fs.mkdirSync(path.dirname(PRIVATE_KEY_FILE), { recursive: true });
  fs.writeFileSync(PRIVATE_KEY_FILE, privateKey, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(PRIVATE_KEY_FILE.replace(/\.pem$/, '.public.pem'), publicKey, 'utf8');
  console.log(`\n✔ Private key successfully saved to: ${PRIVATE_KEY_FILE}`);
  console.log('⚠️ Keep this file secure and private. Never share it.');

  // Convert public key to JWK for Web Crypto API verification in the browser
  const pubKeyObject = crypto.createPublicKey(publicKey);
  const jwk = pubKeyObject.export({ format: 'jwk' });

  // Clean JWK parameters for copy-paste
  const cleanJwk = {
    kty: jwk.kty,
    n: jwk.n,
    e: jwk.e,
    alg: 'RS256',
    ext: true,
    key_ops: ['verify']
  };

  console.log('\n✔ Public Key generated (JWK format):');
  console.log('Copy this object into public/config.js (LICENSE_PUBLIC_KEY), and the PEM printed below into main.js (LICENSE_PUBLIC_KEY_PEM):\n');
  console.log(JSON.stringify(cleanJwk, null, 2));
  console.log('\n' + publicKey);
}

function signLicense(customer, users, devs, admins, expiry) {
  if (!fs.existsSync(PRIVATE_KEY_FILE)) {
    console.error(`❌ Error: Private key file not found at: ${PRIVATE_KEY_FILE}`);
    console.error('Run "node license-tool.js keygen" first to generate key files.');
    process.exit(1);
  }

  const maxUsers = parseInt(users, 10);
  const maxDevs = parseInt(devs, 10);
  const maxAdmins = parseInt(admins, 10);

  if (isNaN(maxUsers) || isNaN(maxDevs) || isNaN(maxAdmins)) {
    console.error('❌ Error: Seats (users, devs, admins) must be valid integers.');
    process.exit(1);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
    console.error('❌ Error: Expiry date must be in YYYY-MM-DD format.');
    process.exit(1);
  }

  const privateKeyPem = fs.readFileSync(PRIVATE_KEY_FILE, 'utf8');

  // Define license capabilities
  const payload = {
    customer,
    max_users: maxUsers,
    max_developers: maxDevs,
    max_admins: maxAdmins,
    expires_at: expiry
  };

  // Sign payload
  const sign = crypto.createSign('SHA256');
  sign.update(JSON.stringify(payload));
  const signature = sign.sign(privateKeyPem, 'base64');

  // Pack payload + signature into a single token string
  const tokenObj = {
    payload,
    signature
  };

  const licenseToken = Buffer.from(JSON.stringify(tokenObj)).toString('base64');

  console.log('\n✔ License successfully generated and signed!');
  console.log('------------------------------------------------------------');
  console.log(`Customer:       ${customer}`);
  console.log(`Seats (Users):  ${maxUsers}`);
  console.log(`Seats (Devs):   ${maxDevs}`);
  console.log(`Seats (Admins): ${maxAdmins}`);
  console.log(`Expires:        ${expiry}`);
  console.log('------------------------------------------------------------');
  console.log('ENTERPRISE LICENSE KEY (Copy and paste in Orchestrator Dashboard):\n');
  console.log(licenseToken);
  console.log('------------------------------------------------------------\n');

  // Keep a register of every license issued, next to the private key.
  const register = path.join(path.dirname(PRIVATE_KEY_FILE), 'issued-licenses.csv');
  if (!fs.existsSync(register)) fs.writeFileSync(register, 'issued_on,customer,expires,fingerprint,license\n');
  fs.appendFileSync(register, [new Date().toISOString().slice(0, 10), JSON.stringify(customer), expiry, fingerprint(licenseToken), licenseToken].join(',') + '\n');
  console.log('Recorded in ' + register);
}

function fingerprint(code) {
  return crypto.createHash('sha256').update(String(code).trim()).digest('hex');
}

// Prints the fingerprints of license codes listed one per line in a file,
// for LEGACY_LICENSE_FINGERPRINTS in main.js. The codes are never printed.
function fingerprintFile(file) {
  const codes = fs.readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  console.log(`${codes.length} license code(s) read. Fingerprints:`);
  codes.forEach(c => console.log(`  '${fingerprint(c)}',`));
}

// CLI routing
const args = process.argv.slice(2);
const command = args[0];

if (command === 'keygen') {
  generateKeys();
} else if (command === 'sign') {
  if (args.length < 6) {
    showHelp();
    process.exit(1);
  }
  signLicense(args[1], args[2], args[3], args[4], args[5]);
} else if (command === 'fingerprint' && args[1]) {
  fingerprintFile(args[1]);
} else {
  showHelp();
}
