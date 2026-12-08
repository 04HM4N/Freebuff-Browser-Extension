// Generates extension/icons/icon-*.png — a rounded tile with a lightning bolt.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from './png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];

const BOLT = [
  [0.58, 0.05],
  [0.27, 0.55],
  [0.46, 0.55],
  [0.4, 0.95],
  [0.74, 0.42],
  [0.53, 0.42],
];

const BLUE = [138, 180, 255];
const TEAL = [94, 234, 212];
const TILE_TOP = [30, 40, 60];
const TILE_BOTTOM = [14, 18, 30];

function sdRoundRect(x, y, w, h, r) {
  const qx = Math.abs(x - w / 2) - (w / 2 - r);
  const qy = Math.abs(y - h / 2) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function inPolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const mix = (a, b, t) => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];
const clamp01 = (v) => Math.min(1, Math.max(0, v));

function render(size) {
  const SS = 4;
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.045;
  const width = size - pad * 2;
  const height = size - pad * 2;
  const radius = size * 0.235;

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let tileHits = 0;
      let boltHits = 0;

      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const fx = px + (sx + 0.5) / SS;
          const fy = py + (sy + 0.5) / SS;
          if (sdRoundRect(fx - pad, fy - pad, width, height, radius) <= 0) tileHits += 1;
          if (inPolygon(fx / size, fy / size, BOLT)) boltHits += 1;
        }
      }

      const tileCoverage = tileHits / (SS * SS);
      const boltCoverage = (boltHits / (SS * SS)) * tileCoverage;
      const offset = (py * size + px) * 4;

      if (tileCoverage <= 0) {
        rgba[offset + 3] = 0;
        continue;
      }

      const tile = mix(TILE_TOP, TILE_BOTTOM, py / size);
      const bolt = mix(BLUE, TEAL, clamp01(1 - py / size * 0.9 - px / size * 0.1));

      const r = tile[0] + (bolt[0] - tile[0]) * (boltCoverage / Math.max(tileCoverage, 1e-6));
      const g = tile[1] + (bolt[1] - tile[1]) * (boltCoverage / Math.max(tileCoverage, 1e-6));
      const b = tile[2] + (bolt[2] - tile[2]) * (boltCoverage / Math.max(tileCoverage, 1e-6));

      rgba[offset] = Math.round(clamp01(r / 255) * 255);
      rgba[offset + 1] = Math.round(clamp01(g / 255) * 255);
      rgba[offset + 2] = Math.round(clamp01(b / 255) * 255);
      rgba[offset + 3] = Math.round(tileCoverage * 255);
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(file, render(size));
  console.log(`icon-${size}.png  ${fs.statSync(file).size} bytes`);
}
