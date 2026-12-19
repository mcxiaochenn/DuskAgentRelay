#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICONS_DIR = path.join(ROOT, 'src-tauri', 'icons');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function blend(dst, offset, r, g, b, a) {
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  dst[offset] = Math.round(r * alpha + dst[offset] * inv);
  dst[offset + 1] = Math.round(g * alpha + dst[offset + 1] * inv);
  dst[offset + 2] = Math.round(b * alpha + dst[offset + 2] * inv);
  dst[offset + 3] = Math.round(Math.min(255, alpha * 255 + dst[offset + 3] * inv));
}

function renderBrandRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size / 40;
  const pad = 1.5 * s;
  const rad = 11.5 * s;

  // Sample quadratic bezier M 11 26 Q 17 14 29 14
  const curvePts = [];
  for (let i = 0; i <= 24; i += 1) {
    const t = i / 24;
    const u = 1 - t;
    curvePts.push([
      (u * u * 11 + 2 * u * t * 17 + t * t * 29) * s,
      (u * u * 26 + 2 * u * t * 14 + t * t * 14) * s,
    ]);
  }

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const off = (y * size + x) * 4;

      // Signed distance to rounded rect
      const cx = Math.max(pad + rad, Math.min(size - pad - rad, px));
      const cy = Math.max(pad + rad, Math.min(size - pad - rad, py));
      const dRect = Math.hypot(px - cx, py - cy) - rad;
      if (dRect > 1.2) continue;

      const aa = Math.max(0, Math.min(1, 0.7 - dRect));
      // Deep Dusklight emerald gradient background
      const grad = (px + py) / (size * 2);
      const bgR = 12 + grad * 12;
      const bgG = 46 + grad * 28;
      const bgB = 36 + grad * 20;
      blend(buf, off, bgR, bgG, bgB, aa);

      // Subtle emerald rim border
      const rim = 1 - Math.min(1, Math.abs(dRect + 0.8 * s) / (1.0 * s));
      if (rim > 0) blend(buf, off, 75, 168, 136, rim * 0.65 * aa);

      // Relay arc
      let minD = Infinity;
      for (let i = 0; i < curvePts.length - 1; i += 1) {
        const d = distToSegment(px, py, curvePts[i][0], curvePts[i][1], curvePts[i + 1][0], curvePts[i + 1][1]);
        if (d < minD) minD = d;
      }
      const arcW = 1.65 * s;
      if (minD < arcW + 1) blend(buf, off, 184, 244, 220, Math.max(0, Math.min(1, arcW + 0.6 - minD)));

      // Relay node 1 (mint white)
      const d1 = Math.hypot(px - 11 * s, py - 26 * s) - 3.6 * s;
      if (d1 < 1) blend(buf, off, 242, 248, 244, Math.max(0, Math.min(1, 0.7 - d1)));

      // Relay node 2 (warm amber gold)
      const d2 = Math.hypot(px - 29 * s, py - 14 * s) - 3.6 * s;
      if (d2 < 1) blend(buf, off, 234, 180, 92, Math.max(0, Math.min(1, 0.7 - d2)));

      // Small signal bars
      const dBar1 = distToSegment(px, py, 17 * s, 26 * s, 25 * s, 26 * s) - 1.2 * s;
      if (dBar1 < 1) blend(buf, off, 19, 192, 151, Math.max(0, Math.min(1, 0.7 - dBar1)));
      const dBar2 = distToSegment(px, py, 21 * s, 19 * s, 21 * s, 23.5 * s) - 1.2 * s;
      if (dBar2 < 1) blend(buf, off, 19, 192, 151, Math.max(0, Math.min(1, 0.7 - dBar2)));
    }
  }
  return buf;
}

function encodeIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
const png32 = encodePng(32, 32, renderBrandRgba(32));
const png128 = encodePng(128, 128, renderBrandRgba(128));
const png256 = encodePng(256, 256, renderBrandRgba(256));

fs.writeFileSync(path.join(ICONS_DIR, '32x32.png'), png32);
fs.writeFileSync(path.join(ICONS_DIR, '128x128.png'), png128);
fs.writeFileSync(path.join(ICONS_DIR, '128x128@2x.png'), png256);
fs.writeFileSync(path.join(ICONS_DIR, 'icon.png'), png256);
fs.writeFileSync(path.join(ICONS_DIR, 'icon.ico'), encodeIco([
  { size: 32, png: png32 },
  { size: 128, png: png128 },
  { size: 256, png: png256 },
]));

console.log('Generated Dusklight icons in', ICONS_DIR);
