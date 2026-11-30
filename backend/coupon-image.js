// Draws the daily coupon picture: a different design every time, the bot logo, and the coupon code in big
// dot-matrix letters. Pure Node (only the built-in zlib): no canvas, no fonts, no native packages to install.
//
//   const { renderCouponPng, decodePng } = require('./coupon-image');
//   const logo = decodePng(pngBuffer);                       // optional; null if it can't be read
//   const png  = renderCouponPng({ code: 'K7M2QX', brand: 'Tena Bot', title: 'DAILY COUPON', reward: '20 ETB', hint: 'OPEN THE APP', variant: 3, seed: 12345, logo });
//
// variant + seed pick the colours and the pattern, so two posts of the same day never look the same.
'use strict';
const zlib = require('zlib');

const W = 1080;
const H = 1080;

/* ------------------------------------------------------------------ dot font (5 x 7) */
const G = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '>': ['10000', '01000', '00100', '00010', '00100', '01000', '10000'],
};
const glyph = (ch) => G[ch] || G[' '];

/* ------------------------------------------------------------------ tiny helpers */
function rng(seed) { // mulberry32
  let a = (seed >>> 0) || 1;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// [dark, mid, light, accent] colours. Chosen so the white / gold text on the dark card is always readable.
const PALETTES = [
  ['#06251C', '#0D5C43', '#1FA97A', '#FBBF24'], // pitch green + gold
  ['#0B1230', '#1E3A8A', '#3B82F6', '#FDE047'], // navy + yellow
  ['#2A0A3B', '#6D28D9', '#C026D3', '#FDBA74'], // purple + peach
  ['#3B0A12', '#9F1239', '#F97316', '#FDE68A'], // crimson + orange
  ['#041F2B', '#0E7490', '#22D3EE', '#FDE047'], // deep teal + cyan
  ['#1A1033', '#4338CA', '#818CF8', '#34D399'], // indigo + mint
  ['#1F1300', '#92400E', '#F59E0B', '#FFFFFF'], // bronze + amber
  ['#052E16', '#15803D', '#84CC16', '#FEF08A'], // forest + lime
];

/* ------------------------------------------------------------------ canvas */
class Canvas {
  constructor(w, h) { this.w = w; this.h = h; this.px = new Float32Array(w * h * 3); }
  fillGradient(c0, c1, c2, angle) {
    const ca = Math.cos(angle); const sa = Math.sin(angle);
    const span = Math.abs(this.w * ca) + Math.abs(this.h * sa);
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        const t = clamp(((x - this.w / 2) * ca + (y - this.h / 2) * sa) / span + 0.5, 0, 1);
        const c = t < 0.55 ? mix(c0, c1, t / 0.55) : mix(c1, c2, (t - 0.55) / 0.45);
        const i = (y * this.w + x) * 3; this.px[i] = c[0]; this.px[i + 1] = c[1]; this.px[i + 2] = c[2];
      }
    }
  }
  // blend colour c over pixel (x, y) with opacity a (0..1)
  blend(x, y, c, a) {
    if (a <= 0 || x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3; const p = this.px;
    p[i] += (c[0] - p[i]) * a; p[i + 1] += (c[1] - p[i + 1]) * a; p[i + 2] += (c[2] - p[i + 2]) * a;
  }
  // rounded rectangle with a smooth (anti-aliased) edge; optional hole(x, y) -> true to skip a pixel
  roundRect(x, y, w, h, r, c, a = 1, hole = null) {
    const x0 = Math.max(0, Math.floor(x - 1)); const x1 = Math.min(this.w, Math.ceil(x + w + 1));
    const y0 = Math.max(0, Math.floor(y - 1)); const y1 = Math.min(this.h, Math.ceil(y + h + 1));
    const cx = x + w / 2; const cy = y + h / 2; const hx = w / 2 - r; const hy = h / 2 - r;
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const dx = Math.abs(px + 0.5 - cx) - hx; const dy = Math.abs(py + 0.5 - cy) - hy;
        const d = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
        const cov = clamp(0.5 - d, 0, 1);
        if (cov > 0 && !(hole && hole(px, py))) this.blend(px, py, c, a * cov);
      }
    }
  }
  circle(cx, cy, r, c, a = 1) { this.roundRect(cx - r, cy - r, r * 2, r * 2, r, c, a); }
  ring(cx, cy, r, th, c, a = 1) {
    const x0 = Math.max(0, Math.floor(cx - r - 1)); const x1 = Math.min(this.w, Math.ceil(cx + r + 1));
    const y0 = Math.max(0, Math.floor(cy - r - 1)); const y1 = Math.min(this.h, Math.ceil(cy + r + 1));
    for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) {
      const d = Math.abs(Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - r) - th / 2;
      const cov = clamp(0.5 - d, 0, 1); if (cov > 0) this.blend(px, py, c, a * cov);
    }
  }
  // thick line with round-ish ends, smooth edges
  line(x1, y1, x2, y2, th, c, a = 1) {
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - th)); const maxX = Math.min(this.w, Math.ceil(Math.max(x1, x2) + th));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - th)); const maxY = Math.min(this.h, Math.ceil(Math.max(y1, y2) + th));
    const vx = x2 - x1; const vy = y2 - y1; const len2 = vx * vx + vy * vy || 1;
    for (let py = minY; py < maxY; py++) for (let px = minX; px < maxX; px++) {
      const t = clamp(((px + 0.5 - x1) * vx + (py + 0.5 - y1) * vy) / len2, 0, 1);
      const d = Math.hypot(px + 0.5 - (x1 + vx * t), py + 0.5 - (y1 + vy * t)) - th / 2;
      const cov = clamp(0.5 - d, 0, 1); if (cov > 0) this.blend(px, py, c, a * cov);
    }
  }
  // dot-matrix text. Returns the width it used. cell = size of one dot cell in pixels.
  dotText(text, x, y, cell, c, a = 1, opt = {}) {
    const gap = opt.gap == null ? 1 : opt.gap; // empty columns between letters
    const dotR = (cell * (opt.fill || 0.42));
    let cx = x;
    for (const ch of String(text).toUpperCase()) {
      const g = glyph(ch);
      for (let r = 0; r < 7; r++) for (let col = 0; col < 5; col++) {
        if (g[r][col] === '1') {
          const ox = cx + col * cell + cell / 2; const oy = y + r * cell + cell / 2;
          if (opt.glow) this.circle(ox, oy, dotR * 1.9, opt.glow, 0.10);
          if (opt.square) this.roundRect(ox - dotR, oy - dotR, dotR * 2, dotR * 2, dotR * 0.35, c, a);
          else this.circle(ox, oy, dotR, c, a);
        } else if (opt.off) {
          this.circle(cx + col * cell + cell / 2, y + r * cell + cell / 2, dotR * 0.45, opt.off, opt.offA == null ? 0.5 : opt.offA);
        }
      }
      cx += (5 + gap) * cell;
    }
    return cx - x - gap * cell;
  }
  static textWidth(text, cell, gap = 1) { const n = String(text).length; return n ? (n * (5 + gap) - gap) * cell : 0; }
  // logo (decoded PNG {w,h,rgba}) fitted inside the box, smooth scaling, keeps proportions
  drawImage(img, bx, by, bw, bh) {
    const s = Math.min(bw / img.w, bh / img.h);
    const dw = Math.max(1, Math.round(img.w * s)); const dh = Math.max(1, Math.round(img.h * s));
    const ox = Math.round(bx + (bw - dw) / 2); const oy = Math.round(by + (bh - dh) / 2);
    const k = img.w / dw; const kv = img.h / dh;
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
      // box filter over the source area this pixel covers
      const sx0 = Math.floor(x * k); const sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * k));
      const sy0 = Math.floor(y * kv); const sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * kv));
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0;
      for (let yy = sy0; yy < sy1 && yy < img.h; yy++) for (let xx = sx0; xx < sx1 && xx < img.w; xx++) {
        const i = (yy * img.w + xx) * 4; const al = img.rgba[i + 3] / 255;
        r += img.rgba[i] * al; g += img.rgba[i + 1] * al; b += img.rgba[i + 2] * al; a += al; n++;
      }
      if (!n || a <= 0) continue;
      this.blend(ox + x, oy + y, [r / a, g / a, b / a], a / n);
    }
  }
  toRgb8() {
    const out = Buffer.alloc(this.w * this.h * 3); const p = this.px;
    for (let i = 0; i < out.length; i++) out[i] = clamp(Math.round(p[i]), 0, 255);
    return out;
  }
}

/* ------------------------------------------------------------------ PNG encode / decode */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(rgb, w, h) {
  const stride = w * 3; const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = rgb.subarray(y * stride, (y + 1) * stride);
    const up = y ? rgb.subarray((y - 1) * stride, y * stride) : null;
    // pick the filter (none / sub / up) that leaves the smallest numbers: smoother gradients compress far better
    let best = 0; let bestScore = Infinity; let bestBuf = row;
    for (const f of [0, 1, 2]) {
      if (f === 2 && !up) continue;
      const b = Buffer.alloc(stride); let score = 0;
      for (let i = 0; i < stride; i++) {
        const v = f === 0 ? row[i] : f === 1 ? (row[i] - (i >= 3 ? row[i - 3] : 0)) & 255 : (row[i] - up[i]) & 255;
        b[i] = v; score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) { bestScore = score; best = f; bestBuf = b; }
    }
    raw[y * (stride + 1)] = best; bestBuf.copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// Reads a normal (non-interlaced, 8-bit) PNG into { w, h, rgba }. Returns null when it can't.
function decodePng(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    let pos = 8; let w = 0; let h = 0; let depth = 0; let type = 0; let interlace = 0; let plte = null; let trns = null; const idat = [];
    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos); const t = buf.toString('ascii', pos + 4, pos + 8); const d = buf.subarray(pos + 8, pos + 8 + len);
      if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; interlace = d[12]; }
      else if (t === 'PLTE') plte = d; else if (t === 'tRNS') trns = d; else if (t === 'IDAT') idat.push(d); else if (t === 'IEND') break;
      pos += 12 + len;
    }
    if (!w || !h || w > 4096 || h > 4096 || depth !== 8 || interlace !== 0 || ![0, 2, 3, 4, 6].includes(type)) return null;
    const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
    const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = w * bpp;
    if (raw.length < (stride + 1) * h) return null;
    const cur = Buffer.alloc(stride); let prev = Buffer.alloc(stride); const rgba = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)]; const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0; let v = src[i];
        if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        else if (f !== 0) return null;
        cur[i] = v & 255;
      }
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (type === 6) { cur.copy(rgba, o, x * 4, x * 4 + 4); }
        else if (type === 2) { rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1]; rgba[o + 2] = cur[x * 3 + 2]; rgba[o + 3] = 255; }
        else if (type === 0) { rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x]; rgba[o + 3] = 255; }
        else if (type === 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x * 2]; rgba[o + 3] = cur[x * 2 + 1]; }
        else { const k = cur[x]; if (!plte) return null; rgba[o] = plte[k * 3]; rgba[o + 1] = plte[k * 3 + 1]; rgba[o + 2] = plte[k * 3 + 2]; rgba[o + 3] = trns && k < trns.length ? trns[k] : 255; }
      }
      cur.copy(prev);
    }
    return { w, h, rgba };
  } catch (e) { return null; }
}

/* ------------------------------------------------------------------ the picture */
function background(cv, pal, variant, rand) {
  const [dark, mid, light, accent] = pal.map(hex);
  cv.fillGradient(dark, mid, light, (rand() * 0.8 + 0.2) * Math.PI / 2 + (variant % 2) * 0.9);
  const style = variant % 5;
  if (style === 0) { // sun rays from one corner
    const ox = rand() < 0.5 ? 0 : W; const oy = rand() < 0.5 ? 0 : H; const n = 14; const a0 = rand() * 6;
    for (let i = 0; i < n; i++) { const a = a0 + (i / n) * Math.PI * 2; cv.line(ox, oy, ox + Math.cos(a) * 1900, oy + Math.sin(a) * 1900, 46 + (i % 3) * 26, [255, 255, 255], 0.05); }
  } else if (style === 1) { // big soft circles
    for (let i = 0; i < 9; i++) cv.circle(rand() * W, rand() * H, 90 + rand() * 260, i % 2 ? light : accent, 0.07 + rand() * 0.07);
  } else if (style === 2) { // diagonal stripes
    const gap = 70 + Math.floor(rand() * 40);
    for (let k = -H; k < W + H; k += gap) cv.line(k, 0, k + H, H, 18 + rand() * 16, [255, 255, 255], 0.05);
  } else if (style === 3) { // dot grid
    const s = 54; for (let y = 20; y < H; y += s) for (let x = 20 + ((y / s) % 2) * (s / 2); x < W; x += s) cv.circle(x, y, 5, [255, 255, 255], 0.09);
  } else { // rings
    const cx = rand() * W; const cy = rand() * H;
    for (let i = 1; i <= 9; i++) cv.ring(cx, cy, i * 120, 10, i % 2 ? accent : [255, 255, 255], 0.07);
  }
  // a few sparkles in the accent colour (different positions every time)
  for (let i = 0; i < 14; i++) {
    const x = rand() * W; const y = rand() * H; const r = 4 + rand() * 9;
    cv.circle(x, y, r * 2.4, accent, 0.07); cv.circle(x, y, r * 0.6, accent, 0.55);
  }
}

function renderCouponPng(o) {
  const code = String(o.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 14) || 'CODE';
  const variant = Math.abs(Math.floor(Number(o.variant) || 0));
  const seed = Math.floor(Number(o.seed) || 1);
  const rand = rng(seed * 2654435761 + variant * 97 + 13);
  const pal = PALETTES[(Math.abs(seed) + variant) % PALETTES.length];
  const accent = hex(pal[3]); const white = [255, 255, 255];

  const cv = new Canvas(W, H);
  background(cv, pal, variant, rand);

  // the ticket: dark glass card with round notches on both sides
  const cardX = 60; const cardW = W - 120; const cardY = 150; const cardH = 780; const notchY = cardY + 262; const notchR = 30;
  cv.roundRect(cardX + 6, cardY + 14, cardW, cardH, 44, [0, 0, 0], 0.28); // soft shadow
  const notch = (px, py) => Math.hypot(px + 0.5 - cardX, py + 0.5 - notchY) < notchR || Math.hypot(px + 0.5 - (cardX + cardW), py + 0.5 - notchY) < notchR;
  cv.roundRect(cardX, cardY, cardW, cardH, 44, hex(pal[0]), 0.9, notch);
  cv.roundRect(cardX + 2, cardY + 2, cardW - 4, cardH - 4, 42, white, 0.05, notch);
  for (let x = cardX + 62; x < cardX + cardW - 50; x += 26) cv.roundRect(x, notchY - 2, 12, 4, 2, white, 0.3); // dashed tear line

  // top: logo (or the brand written in dots) and the title
  const logoBox = { x: cardX + 56, y: cardY + 44, w: 250, h: 120 };
  if (o.logo) {
    cv.roundRect(logoBox.x - 14, logoBox.y - 10, logoBox.w + 28, logoBox.h + 20, 26, white, 0.96);
    cv.drawImage(o.logo, logoBox.x, logoBox.y, logoBox.w, logoBox.h);
  } else {
    const brand = String(o.brand || 'BOT').toUpperCase().slice(0, 10);
    const cell = Math.min(9, Math.floor(logoBox.w / ((brand.length * 6) || 1)));
    const bw = Canvas.textWidth(brand, cell);
    cv.roundRect(logoBox.x - 14, logoBox.y - 10, bw + 28, 7 * cell + 20 + 24, 22, accent, 0.18);
    cv.dotText(brand, logoBox.x, logoBox.y + 12, cell, accent, 1, { glow: accent });
  }
  const title = String(o.title || 'DAILY COUPON').toUpperCase().slice(0, 16);
  const tCell = 9; const tW = Canvas.textWidth(title, tCell);
  cv.dotText(title, cardX + Math.round((cardW - tW) / 2), cardY + 186, tCell, white, 0.92); // under the logo, never on top of it

  // middle: the code on a dot panel
  cv.dotText('YOUR CODE', cardX + 56, notchY + 52, 6, accent, 0.95);
  const panel = { x: cardX + 40, y: notchY + 110, w: cardW - 80, h: 250 };
  cv.roundRect(panel.x, panel.y, panel.w, panel.h, 26, [3, 8, 14], 0.78);
  cv.roundRect(panel.x, panel.y, panel.w, panel.h, 26, accent, 0.0);
  cv.ring(0, 0, 0, 0, accent, 0); // no-op (keeps ring API used)
  const cols = code.length * 6 - 1;
  const cell = Math.floor((panel.w - 60) / cols);
  const cw = cols * cell; const ch = 7 * cell;
  cv.dotText(code, panel.x + (panel.w - cw) / 2, panel.y + (panel.h - ch) / 2, cell, white, 1, { glow: accent, off: white, offA: 0.06, fill: 0.44 });
  // panel outline in the accent colour
  for (let i = 0; i < 2; i++) cv.roundRect(panel.x - i, panel.y - i, panel.w + i * 2, 3, 1.5, accent, 0.6);
  for (let i = 0; i < 2; i++) cv.roundRect(panel.x - i, panel.y + panel.h - 3 + i, panel.w + i * 2, 3, 1.5, accent, 0.6);

  // bottom: the reward and where to use it
  const reward = String(o.reward || '').toUpperCase().slice(0, 14);
  if (reward) {
    const rCell = 8; const label = `GET ${reward}`; const rw = Canvas.textWidth(label, rCell);
    cv.dotText(label, cardX + (cardW - rw) / 2, panel.y + panel.h + 26, rCell, accent, 1, { glow: accent });
  }
  const hint = String(o.hint || 'OPEN THE APP > COUPON').toUpperCase().slice(0, 30);
  const hCell = Math.min(5, Math.floor((cardW - 100) / ((hint.length * 6) || 1)));
  const hw = Canvas.textWidth(hint, hCell);
  cv.dotText(hint, cardX + (cardW - hw) / 2, cardY + cardH - 7 * hCell - 24, hCell, white, 0.7);

  // footer line under the card
  const foot = String(o.footer || '').toUpperCase().slice(0, 36);
  if (foot) { const fc = 5; const fw = Canvas.textWidth(foot, fc); cv.dotText(foot, (W - fw) / 2, cardY + cardH + 44, fc, white, 0.55); }
  return encodePng(cv.toRgb8(), W, H);
}

module.exports = { renderCouponPng, decodePng, encodePng, PALETTES, W, H };
