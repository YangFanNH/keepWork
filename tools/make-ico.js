#!/usr/bin/env node
'use strict';
/**
 * 生成 keepWork 品牌图标（Windows ICO / macOS ICNS / 1024 前景 PNG）。
 *
 * 为什么不用 ImageMagick / rsvg：仓库要能在任何机器上重建图标，
 * 这里只用 Node 内置能力——按每个目标尺寸原生渲染（不是缩放大图），
 * 4×4 超采样做抗锯齿，小尺寸也清晰。
 *
 * 图形：深蓝渐变圆角方块 + 白色 K 字标（三根圆头笔画拼成）。
 * 与旧版 WorkDaddy 的机器人头像刻意区分。
 *
 * 用法：
 *   node tools/make-ico.js                     # 只写 scripts/assets/keepWork.ico
 *   node tools/make-ico.js --all               # ICO + ICNS + keepwork-icon-foreground.png
 *   node tools/make-ico.js --icns out.icns     # 额外导出 ICNS
 *   node tools/make-ico.js --preview out.png   # 额外导出 256px 预览图
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const OUT_ICO = path.join(ROOT, 'scripts', 'assets', 'keepWork.ico');
const OUT_ICNS = path.join(ROOT, 'scripts', 'assets', 'keepWork.icns');
const OUT_FOREGROUND = path.join(ROOT, 'scripts', 'assets', 'keepwork-icon-foreground.png');
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const SS = 4; // 每像素 4×4 子采样

// 品牌色：上浅下深，保证小尺寸下仍是可辨识的蓝
const TOP = [0x4c, 0x8d, 0xff];
const BOTTOM = [0x1e, 0x3f, 0xa8];
const INK = [0xff, 0xff, 0xff];

// ---- 几何 ----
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
  const len2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  return Math.hypot(wx - vx * t, wy - vy * t);
}

// K 的三根笔画（归一化坐标）
const STROKES = [
  { a: [0.345, 0.245], b: [0.345, 0.755], r: 0.066 }, // 竖干
  { a: [0.345, 0.500], b: [0.655, 0.245], r: 0.059 }, // 上撇
  { a: [0.345, 0.500], b: [0.655, 0.755], r: 0.059 }, // 下捺
];

function render(size) {
  const out = Buffer.alloc(size * size * 4);
  const inv = 1 / (size * SS);
  const radius = 0.225;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let bgHits = 0;
      let inkHits = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const px = (x * SS + sx + 0.5) * inv;
          const py = (y * SS + sy + 0.5) * inv;
          if (sdRoundRect(px, py, 0.5, 0.5, 0.5, 0.5, radius) > 0) continue;
          bgHits += 1;
          for (const s of STROKES) {
            if (sdSegment(px, py, s.a[0], s.a[1], s.b[0], s.b[1]) <= s.r) { inkHits += 1; break; }
          }
        }
      }
      const total = SS * SS;
      const alpha = bgHits / total;
      if (alpha === 0) continue;

      // 背景渐变按行取色，笔画覆盖处用白色
      const t = (y + 0.5) / size;
      let r = Math.round(TOP[0] + (BOTTOM[0] - TOP[0]) * t);
      let g = Math.round(TOP[1] + (BOTTOM[1] - TOP[1]) * t);
      let b = Math.round(TOP[2] + (BOTTOM[2] - TOP[2]) * t);
      const ink = inkHits / total;
      if (ink > 0) {
        r = Math.round(r * (1 - ink) + INK[0] * ink);
        g = Math.round(g * (1 - ink) + INK[1] * ink);
        b = Math.round(b * (1 - ink) + INK[2] * ink);
      }

      const o = (y * size + x) * 4;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

// ---- ICO（32 位 BMP 条目）----
function bmpEntry(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND 两张图
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4, 20);

  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const src = (size - 1 - y) * size * 4; // BMP 自下而上
    for (let x = 0; x < size; x += 1) {
      const s = src + x * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }

  const maskRow = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskRow * size);
  return Buffer.concat([header, pixels, mask]);
}

function buildIco(entries) {
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach((entry, i) => {
    const e = 6 + i * 16;
    header.writeUInt8(entry.size >= 256 ? 0 : entry.size, e);
    header.writeUInt8(entry.size >= 256 ? 0 : entry.size, e + 1);
    header.writeUInt8(0, e + 2);
    header.writeUInt8(0, e + 3);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(entry.data.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += entry.data.length;
  });
  return Buffer.concat([header, ...entries.map((e) => e.data)]);
}

// ---- PNG（预览用）----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function toPng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- ICNS（PNG 压缩条目；macOS 10.7+ 原生支持）----
const ICNS_ENTRIES = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];

function buildIcns() {
  const pngCache = new Map();
  const entries = [];
  for (const [type, size] of ICNS_ENTRIES) {
    let data = pngCache.get(size);
    if (!data) {
      data = toPng(size, render(size));
      pngCache.set(size, data);
    }
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'latin1');
    header.writeUInt32BE(data.length + 8, 4);
    entries.push(Buffer.concat([header, data]));
  }
  const body = Buffer.concat(entries);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'latin1');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

// ---- 主流程 ----
const rendered = SIZES.map((size) => ({ size, rgba: render(size) }));
fs.mkdirSync(path.dirname(OUT_ICO), { recursive: true });
fs.writeFileSync(OUT_ICO, buildIco(rendered.map((r) => ({ size: r.size, data: bmpEntry(r.size, r.rgba) }))));
console.log(`已生成 ${path.relative(ROOT, OUT_ICO)}（${SIZES.join('/')}，${fs.statSync(OUT_ICO).size} 字节）`);

const all = process.argv.includes('--all');
const icnsIndex = process.argv.indexOf('--icns');
const icnsOut = all
  ? OUT_ICNS
  : icnsIndex > 0 && process.argv[icnsIndex + 1] && !process.argv[icnsIndex + 1].startsWith('--')
    ? path.resolve(process.argv[icnsIndex + 1])
    : '';
if (icnsOut) {
  fs.mkdirSync(path.dirname(icnsOut), { recursive: true });
  fs.writeFileSync(icnsOut, buildIcns());
  console.log(`已生成 ${path.relative(ROOT, icnsOut)}（${fs.statSync(icnsOut).size} 字节）`);
}

if (all) {
  fs.writeFileSync(OUT_FOREGROUND, toPng(1024, render(1024)));
  console.log(`已生成 ${path.relative(ROOT, OUT_FOREGROUND)}（1024×1024，${fs.statSync(OUT_FOREGROUND).size} 字节）`);
}

const previewIndex = process.argv.indexOf('--preview');
if (previewIndex > 0 && process.argv[previewIndex + 1]) {
  const big = render(256);
  const out = path.resolve(process.argv[previewIndex + 1]);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, toPng(256, big));
  console.log(`预览图：${out}`);
}
