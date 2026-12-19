#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'release', 'DuskAgentRelay');

const desktopExe = path.join(ROOT, 'src-tauri', 'target', 'release', 'dusk-agent-relay-desktop.exe');
const sidecarExe = path.join(ROOT, 'src-tauri', 'binaries', 'dusk-relay-core-x86_64-pc-windows-msvc.exe');

if (!fs.existsSync(desktopExe)) {
  console.error('Missing Tauri release binary. Run `pnpm exec tauri build --no-bundle` first.');
  process.exit(1);
}
if (!fs.existsSync(sidecarExe)) {
  console.error('Missing SEA sidecar binary. Run `pnpm build:sidecar` first.');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const outDesktop = path.join(OUT_DIR, 'DuskAgentRelay.exe');
const outSidecar = path.join(OUT_DIR, 'dusk-relay-core.exe');
fs.copyFileSync(desktopExe, outDesktop);
fs.copyFileSync(sidecarExe, outSidecar);

const desktopMb = (fs.statSync(outDesktop).size / (1024 * 1024)).toFixed(2);
const sidecarMb = (fs.statSync(outSidecar).size / (1024 * 1024)).toFixed(1);
console.log(`Portable Windows app ready in ${OUT_DIR}:`);
console.log(`  - DuskAgentRelay.exe (${desktopMb} MB)`);
console.log(`  - dusk-relay-core.exe (${sidecarMb} MB)`);
