#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { inject } from 'postject';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const SEA_WORK_DIR = path.join(ROOT, 'build', 'sea');
const BUNDLE_PATH = path.join(SEA_WORK_DIR, 'relay-bundle.cjs');
const BLOB_PATH = path.join(SEA_WORK_DIR, 'sea-prep.blob');
const CONFIG_PATH = path.join(SEA_WORK_DIR, 'sea-config.json');

function targetTriple() {
  if (process.platform === 'win32') return process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
}

function collectFiles(dir, prefix = '') {
  const entries = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(entries, collectFiles(full, rel));
    } else if (entry.isFile()) {
      entries['dist/' + rel] = full;
    }
  }
  return entries;
}

async function main() {
  fs.mkdirSync(SEA_WORK_DIR, { recursive: true });

  console.log('[1/4] Building frontend static assets (Vite)...');
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  execFileSync(process.execPath, [viteBin, 'build'], { cwd: ROOT, stdio: 'inherit' });

  console.log('[2/4] Bundling Node SEA sidecar with esbuild...');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'sea-entry.js')],
    outfile: BUNDLE_PATH,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    sourcemap: false,
    external: ['node:sea', 'node:sqlite'],
    logLevel: 'info',
  });

  console.log('[3/4] Generating SEA blob with embedded dist/ assets...');
  const assets = collectFiles(DIST_DIR);
  const seaConfig = {
    main: BUNDLE_PATH,
    output: BLOB_PATH,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets,
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(seaConfig, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', CONFIG_PATH], { cwd: ROOT, stdio: 'inherit' });

  console.log('[4/4] Injecting SEA blob into sidecar executable...');
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binariesDir = path.join(ROOT, 'src-tauri', 'binaries');
  fs.mkdirSync(binariesDir, { recursive: true });
  const outBinary = path.join(binariesDir, `dusk-relay-core-${targetTriple()}${ext}`);
  fs.copyFileSync(process.execPath, outBinary);
  fs.chmodSync(outBinary, 0o755);

  const blob = fs.readFileSync(BLOB_PATH);
  await inject(outBinary, 'NODE_SEA_BLOB', blob, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    machoSegmentName: process.platform === 'darwin' ? 'NODE_SEA' : undefined,
  });

  const stat = fs.statSync(outBinary);
  console.log(`Sidecar built successfully: ${outBinary} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
}

main().catch((error) => {
  console.error('[build-sea] Failed:', error);
  process.exit(1);
});
