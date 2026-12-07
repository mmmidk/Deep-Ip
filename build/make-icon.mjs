// Generates the Deep-Ip mark without native image tooling. Pure Node raster:
// supersampled RGBA, written as PNG, then png2icons for .ico and .icns.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { ROOT } from "./targets.mjs";

const require = createRequire(import.meta.url);
const png2icons = require("png2icons");

const OUT = path.join(ROOT, "build", "icon");
const SRC = path.join(ROOT, "brand", "logo.svg");
const SS = 4; // supersample factor
const SIZE = 1024;

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function png(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (edge0, edge1, x) => {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

function mix(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

// Mark: rounded dark tile, light orbit ring with a gap, light exit node on the
// gap, small centre dot. Flat monochrome so it reads at 16px.
const BG = [0x0b, 0x0b, 0x0e];
const RING = [0xe8, 0xe8, 0xe8];
const NODE = [0xfa, 0xfa, 0xfa];
const INK = [0x05, 0x05, 0x07];

function sample(wx, wy) {
  // wx, wy in 0..1 design space
  const cx = 0.5;
  const cy = 0.5;
  const dx = wx - cx;
  const dy = wy - cy;
  const r = Math.hypot(dx, dy);

  // tile
  const inset = 0.02;
  const radius = 0.235;
  const qx = Math.abs(wx - 0.5) - (0.5 - inset - radius);
  const qy = Math.abs(wy - 0.5) - (0.5 - inset - radius);
  const dTile = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
  const tileA = 1 - smooth(-0.0015, 0.0015, dTile);
  if (tileA <= 0) return [0, 0, 0, 0];

  let color = BG;

  // orbit ring, thickness .038, gap around the exit node at -35deg
  const ringR = 0.315;
  const ringT = 0.038;
  const ringA = 1 - smooth(ringT - 0.004, ringT + 0.004, Math.abs(r - ringR));
  const angle = Math.atan2(dy, dx); // -PI..PI
  const gapCenter = -0.62;
  let gap = Math.abs(angle - gapCenter);
  if (gap > Math.PI) gap = 2 * Math.PI - gap;
  const gapMask = smooth(0.30, 0.38, gap);
  const ring = ringA * gapMask;
  color = mix(color, RING, ring);

  // exit node
  const nodeX = cx + Math.cos(gapCenter) * ringR;
  const nodeY = cy + Math.sin(gapCenter) * ringR;
  const nodeR = 0.072;
  const dNode = Math.hypot(wx - nodeX, wy - nodeY);
  const node = 1 - smooth(nodeR - 0.004, nodeR + 0.004, dNode);
  color = mix(color, NODE, node);

  // inner dot
  const dDot = Math.hypot(dx, dy);
  const dotA = 1 - smooth(0.105, 0.113, dDot);
  color = mix(color, INK, dotA);
  const dotRing = 1 - smooth(0.013, 0.017, Math.abs(dDot - 0.155));
  color = mix(color, mix(RING, [0xae, 0xae, 0xae], 0.4), dotRing * 0.85);

  return [color[0], color[1], color[2], tileA];
}

function render(size) {
  const out = Buffer.alloc(size * size * 4);
  const n = size * SS;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const px = (x + (sx + 0.5) / SS) / size;
          const py = (y + (sy + 0.5) / SS) / size;
          const s = sample(px, py);
          r += s[0] * s[3];
          g += s[1] * s[3];
          b += s[2] * s[3];
          a += s[3];
        }
      }
      const count = SS * SS;
      const alpha = a / count;
      const i = (y * size + x) * 4;
      if (alpha > 0) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round(alpha * 255);
      }
    }
  }
  return png(size, size, out);
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });

  const big = render(SIZE);
  const pngPath = path.join(OUT, "icon.png");
  fs.writeFileSync(pngPath, big);
  console.log(`[icon] ${pngPath} ${(big.length / 1024).toFixed(1)} KB`);

  // small runtime/tray mark
  fs.writeFileSync(path.join(OUT, "icon-256.png"), render(256));
  fs.writeFileSync(path.join(OUT, "icon-64.png"), render(64));

  const ico = png2icons.createICO(big, png2icons.BICUBIC, 0, false);
  if (ico) {
    fs.writeFileSync(path.join(OUT, "icon.ico"), ico);
    console.log(`[icon] icon.ico ${(ico.length / 1024).toFixed(1)} KB`);
  }
  const icns = png2icons.createICNS(big, png2icons.BICUBIC, 0);
  if (icns) {
    fs.writeFileSync(path.join(OUT, "icon.icns"), icns);
    console.log(`[icon] icon.icns ${(icns.length / 1024).toFixed(1)} KB`);
  }

  // documentation copy of the same mark
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect x="10" y="10" width="492" height="492" rx="120" fill="#0b0b0e"/>
  <circle cx="256" cy="256" r="161" fill="none" stroke="#e8e8e8" stroke-width="19"
    stroke-dasharray="832 180" stroke-dashoffset="96" stroke-linecap="round"/>
  <circle cx="355" cy="196" r="37" fill="#fafafa"/>
  <circle cx="256" cy="256" r="58" fill="#050507"/>
  <circle cx="256" cy="256" r="32" fill="none" stroke="#aeaeae" stroke-width="8"/>
</svg>
`;
  fs.writeFileSync(SRC, svg);
  console.log(`[icon] ${SRC}`);
}

main();
