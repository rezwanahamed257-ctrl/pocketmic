// Generate the PNG app icons the PWA needs. Android and iOS ignore SVG icons.
// No image library: raw RGBA pixels, deflate, PNG chunks.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const BG = [8, 9, 12];
const FG = [110, 243, 197];

/* ---------- geometry (in 512 px space) ---------- */

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  return Math.hypot(wx - vx * t, wy - vy * t);
}

// Arc of a circle, only the lower half (y >= cy).
function sdLowerArc(px, py, cx, cy, r) {
  if (py >= cy) return Math.abs(Math.hypot(px - cx, py - cy) - r);
  const d1 = Math.hypot(px - (cx - r), py - cy);
  const d2 = Math.hypot(px - (cx + r), py - cy);
  return Math.min(d1, d2);
}

/** 1 = glyph, 0 = plate. `pad` shrinks the glyph for maskable icons. */
function coverageAt(x, y, size, pad) {
  const s = size / 512;
  const px = x / s;
  const py = y / s;
  const c = 256;
  const k = 1 - pad;

  const capsule =
    sdRoundRect(px - c, py - c, 0, -54 * k, 60 * k, 90 * k, 60 * k) <= 0 && k > 0;
  const arc = Math.abs(sdLowerArc(px - c, py - c, 0, 0, 100 * k) - 0) <= 13 * k;
  // Limit the arc to the lower half plus the two shoulders.
  const arcMask = py - c >= -6;
  const stem = sdSegment(px - c, py - c, 0, 100 * k, 0, 156 * k) <= 13 * k;

  if (k <= 0) return 0;
  if (capsule) return 1;
  if (arc && arcMask) return 1;
  if (stem) return 1;
  return 0;
}

function render(size, pad) {
  const px = Buffer.alloc(size * size * 4);
  const SS = 3; // 3x3 supersampling for smooth edges
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let cov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          cov += coverageAt(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS, size, pad);
        }
      }
      cov /= SS * SS;
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        px[i + c] = Math.round(BG[c] + (FG[c] - BG[c]) * cov);
      }
      px[i + 3] = 255;
    }
  }
  return px;
}

/* ---------- PNG writer ---------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const jobs = [
  ['web/icon-192.png', 192, 0],
  ['web/icon-512.png', 512, 0],
  ['web/icon-maskable-512.png', 512, 0.18],
];

for (const [path, size, pad] of jobs) {
  const out = png(size, render(size, pad));
  writeFileSync(path, out);
  console.log(`${path}  ${size}x${size}  ${(out.length / 1024).toFixed(1)} kB`);
}

// Windows installer / shortcut icon: one 256 px PNG inside an ICO container.
mkdirSync('installer', { recursive: true });
const icoPng = png(256, render(256, 0));
const icoHeader = Buffer.alloc(22);
icoHeader.writeUInt16LE(1, 2); // icon
icoHeader.writeUInt16LE(1, 4); // one image
icoHeader[6] = 0; // 256 px
icoHeader[7] = 0; // 256 px
icoHeader.writeUInt16LE(1, 10); // planes
icoHeader.writeUInt16LE(32, 12); // bits per pixel
icoHeader.writeUInt32LE(icoPng.length, 14);
icoHeader.writeUInt32LE(22, 18); // data offset
const ico = Buffer.concat([icoHeader, icoPng]);
writeFileSync('installer/pocketmic.ico', ico);
console.log(`installer/pocketmic.ico  256x256  ${(ico.length / 1024).toFixed(1)} kB`);
