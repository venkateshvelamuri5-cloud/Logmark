/**
 * Build script to create both Logmark and SLM Forge Windows executables.
 * 
 * Usage: node build-both.js
 * 
 * This script:
 * 1. Builds "Logmark Setup 8.0.0.exe" with Logmark branding
 * 2. Temporarily patches package.json for SLM Forge branding
 * 3. Builds "SLM Forge Setup 8.0.0.exe"
 * 4. Restores original package.json
 * 5. Copies both executables to logmark_release/
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PKG_PATH = path.join(__dirname, 'package.json');
const RELEASE_DIR = path.join(__dirname, 'logmark_release');
const DIST_DIR = path.join(__dirname, 'dist');

// Read original package.json
const originalPkg = fs.readFileSync(PKG_PATH, 'utf8');
const pkg = JSON.parse(originalPkg);
const version = pkg.version;

console.log(`\n═══════════════════════════════════════════`);
console.log(`  Building Logmark & SLM Forge v${version}`);
console.log(`═══════════════════════════════════════════\n`);

// Helper to copy branding assets
function setBrandingAssets(brand) {
  console.log(`  → Setting image assets for ${brand}...`);
  if (brand === 'Logmark') {
    fs.copyFileSync(path.join(__dirname, 'logo-logmark.png'), path.join(__dirname, 'logo.png'));
    fs.copyFileSync(path.join(__dirname, 'icon-logmark.png'), path.join(__dirname, 'icon.png'));
    fs.copyFileSync(path.join(__dirname, 'icon-logmark.ico'), path.join(__dirname, 'icon.ico'));
  } else if (brand === 'SLM Forge') {
    fs.copyFileSync(path.join(__dirname, 'logo-slm.png'), path.join(__dirname, 'logo.png'));
    fs.copyFileSync(path.join(__dirname, 'icon-slm.png'), path.join(__dirname, 'icon.png'));
    fs.copyFileSync(path.join(__dirname, 'icon-slm.ico'), path.join(__dirname, 'icon.ico'));
  }
}

// ── Step 1: Build Logmark ──────────────────────────────────
console.log('▶ [1/4] Building Logmark Setup...');
try {
  setBrandingAssets('Logmark');
  execSync('npx electron-builder --win', { stdio: 'inherit', cwd: __dirname });
  console.log('✔ Logmark build complete.\n');
} catch (e) {
  console.error('✖ Logmark build failed:', e.message);
  process.exit(1);
}

// Copy Logmark exe to release folder
const logmarkExe = path.join(DIST_DIR, `Logmark Setup ${version}.exe`);
if (fs.existsSync(logmarkExe)) {
  const dest = path.join(RELEASE_DIR, `Logmark Setup ${version}.exe`);
  fs.copyFileSync(logmarkExe, dest);
  console.log(`  → Copied to: ${dest}`);
}

// ── Step 2: Patch package.json for SLM Forge ───────────────
console.log('\n▶ [2/4] Patching for SLM Forge...');
const slmPkg = JSON.parse(originalPkg);
slmPkg.name = 'slm-forge';
slmPkg.productName = 'SLM Forge';
slmPkg.description = 'SLM Forge Enterprise Platform';
slmPkg.author = 'SLM Forge';
slmPkg.build.appId = 'com.slmforge.app';
slmPkg.build.productName = 'SLM Forge';
fs.writeFileSync(PKG_PATH, JSON.stringify(slmPkg, null, 2) + '\n');
setBrandingAssets('SLM Forge');
console.log('  → package.json and assets patched for SLM Forge branding.\n');

// ── Step 3: Build SLM Forge ────────────────────────────────
console.log('▶ [3/4] Building SLM Forge Setup...');
try {
  execSync('npx electron-builder --win', { stdio: 'inherit', cwd: __dirname });
  console.log('✔ SLM Forge build complete.\n');
} catch (e) {
  console.error('✖ SLM Forge build failed:', e.message);
  // Restore original before exiting
  setBrandingAssets('Logmark');
  fs.writeFileSync(PKG_PATH, originalPkg);
  process.exit(1);
}

// Copy SLM Forge exe to release folder
const slmExe = path.join(DIST_DIR, `SLM Forge Setup ${version}.exe`);
if (fs.existsSync(slmExe)) {
  const dest = path.join(RELEASE_DIR, `SLM Forge Setup ${version}.exe`);
  fs.copyFileSync(slmExe, dest);
  console.log(`  → Copied to: ${dest}`);
}

// ── Step 4: Restore original package.json ──────────────────
console.log('\n▶ [4/4] Restoring original package.json...');
setBrandingAssets('Logmark');
fs.writeFileSync(PKG_PATH, originalPkg);
console.log('  → Restored.\n');

console.log('═══════════════════════════════════════════');
console.log('  ✅ Both executables built successfully!');
console.log(`  📦 Logmark Setup ${version}.exe`);
console.log(`  📦 SLM Forge Setup ${version}.exe`);
console.log(`  📁 Output: ${RELEASE_DIR}`);
console.log('═══════════════════════════════════════════\n');
