#!/usr/bin/env node
// Generates the extension icons (a white padlock on an indigo rounded square)
// as PNGs at 16/32/48/128 px. Zero dependencies: shapes are rendered from
// signed distance functions with supersampling, and the PNG container is
// written by hand (RGBA8 + zlib IDAT).
//
//   node tools/make-icons.mjs

import { deflateSync } from 'node:zlib';
import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ---- PNG encoding ----------------------------------------------------------

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // raw scanlines, each prefixed with filter byte 0
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- Shape rendering (coordinates in a 0..128 design space) ----------------

const sdRoundRect = (px, py, cx, cy, hw, hh, r) => {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const sdCircle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;

function lockDistance(px, py) {
  // shackle: ring around (64,52), outer r24 / inner r15, upper half only
  const ring = Math.max(sdCircle(px, py, 64, 52, 24), -sdCircle(px, py, 64, 52, 15));
  const shackle = Math.max(ring, py - 52);
  // body with keyhole (small circle + stem) carved out
  const keyhole = Math.min(
    sdCircle(px, py, 64, 76, 6.5),
    sdRoundRect(px, py, 64, 88, 3.5, 8, 3),
  );
  const body = Math.max(sdRoundRect(px, py, 64, 82, 30, 22, 9), -keyhole);
  return Math.min(shackle, body);
}

const BG = [79, 70, 229]; // #4f46e5
const FG = [255, 255, 255];

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 3; // 3x3 supersampling
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgCov = 0;
      let fgCov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = ((x + (sx + 0.5) / SS) / size) * 128;
          const py = ((y + (sy + 0.5) / SS) / size) * 128;
          if (sdRoundRect(px, py, 64, 64, 60, 60, 28) < 0) {
            bgCov++;
            if (lockDistance(px, py) < 0) fgCov++;
          }
        }
      }
      bgCov /= SS * SS;
      fgCov /= SS * SS;
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        // foreground over background, premultiplied against transparency
        rgba[i + c] = Math.round(BG[c] * (bgCov - fgCov) + FG[c] * fgCov);
      }
      rgba[i + 3] = Math.round(bgCov * 255);
    }
  }
  return encodePng(size, rgba);
}

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
await mkdir(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = join(outDir, `icon${size}.png`);
  await writeFile(file, renderIcon(size));
  console.log(`wrote ${file}`);
}
