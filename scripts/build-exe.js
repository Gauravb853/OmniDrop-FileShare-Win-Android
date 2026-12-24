// scripts/build-exe.js - Build standalone OmniDrop.exe using Node.js built-in SEA support (zero external dependencies)
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const serverDir = path.join(rootDir, 'server');
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');
const outExe = path.join(distDir, 'OmniDrop.exe');

function collectFiles(dir, prefix = '') {
  const results = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(results, collectFiles(full, rel));
    } else if (entry.isFile()) {
      results[`public/${rel}`] = full;
    }
  }
  return results;
}

function buildBundle() {
  const files = fs.readdirSync(serverDir).filter(f => f.endsWith('.js')).sort();
  const parts = [];
  parts.push(`'use strict';`);
  parts.push(`const __nativeRequire = require;`);
  parts.push(`const __path = __nativeRequire('node:path');`);
  parts.push(`const __modules = {};`);
  parts.push(`const __cache = {};`);
  parts.push(`function __resolve(fromId, reqPath) {`);
  parts.push(`  if (!reqPath.startsWith('.')) return null;`);
  parts.push(`  const base = __path.posix.dirname(fromId);`);
  parts.push(`  let target = __path.posix.normalize(__path.posix.join(base, reqPath));`);
  parts.push(`  if (!target.startsWith('./') && !target.startsWith('/')) target = './' + target;`);
  parts.push(`  if (__modules[target]) return target;`);
  parts.push(`  if (__modules[target + '.js']) return target + '.js';`);
  parts.push(`  return null;`);
  parts.push(`}`);
  parts.push(`function __require(fromId, reqPath) {`);
  parts.push(`  const id = __resolve(fromId, reqPath);`);
  parts.push(`  if (!id) return __nativeRequire(reqPath);`);
  parts.push(`  if (__cache[id]) return __cache[id].exports;`);
  parts.push(`  const mod = { exports: {} };`);
  parts.push(`  __cache[id] = mod;`);
  parts.push(`  const localReq = (p) => __require(id, p);`);
  parts.push(`  localReq.main = null;`);
  parts.push(`  __modules[id](mod.exports, localReq, mod, id, __path.posix.dirname(id));`);
  parts.push(`  return mod.exports;`);
  parts.push(`}`);

  for (const file of files) {
    const id = `./server/${file}`;
    const src = fs.readFileSync(path.join(serverDir, file), 'utf8');
    parts.push(`__modules[${JSON.stringify(id)}] = function(exports, require, module, __filename, __dirname) {\n${src}\n};`);
  }

  parts.push(`process.on('uncaughtException', (err) => {`);
  parts.push(`  console.error('\\n[FATAL] OmniDrop error:', err && err.stack ? err.stack : err);`);
  parts.push(`  if (process.stdin.isTTY) { console.log('\\nPress Enter to exit...'); process.stdin.once('data', () => process.exit(1)); }`);
  parts.push(`  else { process.exit(1); }`);
  parts.push(`});`);
  parts.push(`const { startServer } = __require('./entry.js', './server/index.js');`);
  parts.push(`startServer();`);

  return parts.join('\n\n');
}

console.log('🔨 Building standalone OmniDrop.exe...');

if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-sea-'));
try {
  const bundlePath = path.join(tempDir, 'bundle.js');
  const seaConfigPath = path.join(tempDir, 'sea-config.json');

  const bundleSource = buildBundle();
  fs.writeFileSync(bundlePath, bundleSource, 'utf8');

  const assets = collectFiles(publicDir);
  const seaConfig = {
    main: bundlePath,
    output: outExe,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets,
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');

  console.log(`📦 Embedding ${Object.keys(assets).length} frontend assets + server bundle...`);
  execFileSync(process.execPath, ['--build-sea', seaConfigPath], { stdio: 'inherit' });

  const stats = fs.statSync(outExe);
  console.log('\n🎉 Standalone executable built successfully!');
  console.log(`📍 Output: ${outExe}`);
  console.log(`📏 Size:   ${(stats.size / (1024 * 1024)).toFixed(1)} MB`);
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
