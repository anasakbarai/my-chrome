import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, "../extension/icons");

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Crisp geometric "M" polygon in normalized 0..100 coordinates (matches my-chrome-logo.svg)
const LETTER_M_POLY = [
  [28.5, 71.0],
  [28.5, 29.0],
  [35.5, 29.0],
  [50.0, 56.5],
  [64.5, 29.0],
  [71.5, 29.0],
  [71.5, 71.0],
  [64.9, 71.0],
  [64.9, 41.8],
  [52.5, 65.2],
  [47.5, 65.2],
  [35.1, 41.8],
  [35.1, 71.0],
];

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// Exact Material Deep Orange 600 (#F4511E) circular badge + crisp white "M"
const BG_RGB = [244, 81, 30];
const FG_RGB = [255, 255, 255];

function renderMyChromeIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = size <= 48 ? 8 : 6;
  const invSamples2 = 1 / (samples * samples);
  const radius = 47.0;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((px + (sx + 0.5) / samples) / size) * 100;
          const v = ((py + (sy + 0.5) / samples) / size) * 100;
          const dist = Math.hypot(u - 50, v - 50);

          if (dist <= radius) {
            const inLetter = pointInPolygon(u, v, LETTER_M_POLY);
            const [r, g, b] = inLetter ? FG_RGB : BG_RGB;
            rAcc += r;
            gAcc += g;
            bAcc += b;
            aAcc += 1;
          }
        }
      }

      const alpha = aAcc * invSamples2;
      const idx = (py * size + px) * 4;
      if (alpha > 0.001) {
        rgba[idx] = Math.min(255, Math.round((rAcc * invSamples2) / alpha));
        rgba[idx + 1] = Math.min(255, Math.round((gAcc * invSamples2) / alpha));
        rgba[idx + 2] = Math.min(255, Math.round((bAcc * invSamples2) / alpha));
        rgba[idx + 3] = Math.min(255, Math.round(alpha * 255));
      }
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderMyChromeIcon(size);
  const outPath = path.join(ICONS_DIR, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
