"use strict";
// Zero-dependency HD GIF89a encoder for animated LighterDeck PnL cards.
// Uses an adaptive Median-Cut 255-color palette (16 pinned UI/brand colors + 239 adaptive colors
// from the actual frames), gentle 4x4 Bayer ordered dithering (eliminates glow & GIF banding
// without temporal flicker), and transparent inter-frame delta cropping for small HD files.
const PnlGif = (() => {
  const TRANS = 255;
  const MAX_COLORS = 255; // 0..254 usable colors, 255 reserved for inter-frame transparency

  // Exact LighterDeck UI, background, accent, and smooth anti-aliasing ramps pinned into slots 0..35
  // so crisp text and borders never bleed into GIF colors or lose mid-tone anti-aliasing steps.
  const PINNED = (() => {
    const out = [
      [8, 11, 16],     // #080b10 top bg
      [10, 15, 22],    // #0a0f16 mid bg
      [13, 19, 29],    // #0d131d bottom bg
      [21, 29, 40],    // subtle grid/border
      [42, 54, 68],    // pill border
      [197, 208, 220], // #c5d0dc secondary text
      [255, 255, 255], // pure white
    ];
    const ramp = (c1, steps) => {
      for (const t of steps) {
        out.push([
          Math.round(10 + t * (c1[0] - 10)),
          Math.round(15 + t * (c1[1] - 15)),
          Math.round(22 + t * (c1[2] - 22)),
        ]);
      }
    };
    // 8-step neutral cool-slate text anti-aliasing ramp (#0a0f16 -> #e6edf3)
    ramp([230, 237, 243], [0.12, 0.24, 0.36, 0.48, 0.60, 0.72, 0.85, 1.0]);
    // 6-step emerald text AA & glow ramp (#0a0f16 -> #2bd9a4)
    ramp([43, 217, 164], [0.08, 0.16, 0.28, 0.45, 0.68, 1.0]);
    // 6-step coral text AA & glow ramp (#0a0f16 -> #f2546d)
    ramp([242, 84, 109], [0.08, 0.16, 0.28, 0.45, 0.68, 1.0]);
    // 4-step amber AA ramp (#0a0f16 -> #e8b14a) for PAPER pill
    ramp([232, 177, 74], [0.22, 0.45, 0.72, 1.0]);
    // 3-step blue AA ramp (#0a0f16 -> #58a6ff) for PAIR pill
    ramp([88, 166, 255], [0.28, 0.62, 1.0]);
    return out;
  })();

  // Normalized 4x4 Bayer ordered dithering matrix in [-0.5, +0.5]
  const BAYER4 = [
     0,  8,  2, 10,
    12,  4, 14,  6,
     3, 11,  1,  9,
    15,  7, 13,  5,
  ].map((v) => v / 16 - 0.5);

  // Build a 256-entry RGB palette fitted to the frames using weighted Median Cut
  function buildAdaptivePalette(framesRgba) {
    const hist = new Uint32Array(32768);
    const nFrames = framesRgba.length;
    const totalPx = framesRgba[0].length >> 2;
    // Sample ~25,000 pixels across all frames (fast & representative)
    const step = Math.max(1, Math.floor((totalPx * nFrames) / 25000));
    let offset = 0;
    for (let f = 0; f < nFrames; f++) {
      const rgba = framesRgba[f];
      for (let i = offset; i < totalPx; i += step) {
        const p = i << 2;
        const key = ((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3);
        hist[key]++;
      }
      offset = (offset + 7) % step;
    }

    const bins = [];
    for (let k = 0; k < 32768; k++) {
      const w = hist[k];
      if (!w) continue;
      const r5 = (k >> 10) & 31, g5 = (k >> 5) & 31, b5 = k & 31;
      bins.push({
        r: (r5 << 3) | (r5 >> 2),
        g: (g5 << 3) | (g5 >> 2),
        b: (b5 << 3) | (b5 >> 2),
        w,
      });
    }

    const makeBox = (arr) => {
      let r0 = 255, r1 = 0, g0 = 255, g1 = 0, b0 = 255, b1 = 0, tw = 0;
      for (let i = 0; i < arr.length; i++) {
        const x = arr[i];
        if (x.r < r0) r0 = x.r; if (x.r > r1) r1 = x.r;
        if (x.g < g0) g0 = x.g; if (x.g > g1) g1 = x.g;
        if (x.b < b0) b0 = x.b; if (x.b > b1) b1 = x.b;
        tw += x.w;
      }
      const dr = (r1 - r0) * 1.15, dg = (g1 - g0) * 1.4, db = (b1 - b0) * 0.9;
      const axis = dg >= dr && dg >= db ? "g" : dr >= db ? "r" : "b";
      const span = Math.max(dr, dg, db);
      return { arr, tw, axis, score: arr.length > 1 ? span * Math.sqrt(tw) : 0 };
    };

    const target = MAX_COLORS - PINNED.length;
    const boxes = bins.length ? [makeBox(bins)] : [];
    while (boxes.length < target) {
      let bestIdx = -1, bestScore = 0;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].score > bestScore) { bestScore = boxes[i].score; bestIdx = i; }
      }
      if (bestIdx === -1) break;
      const box = boxes[bestIdx];
      const ax = box.axis;
      box.arr.sort((a, b) => a[ax] - b[ax]);
      const half = box.tw / 2;
      let acc = 0, split = 1;
      for (let i = 0; i < box.arr.length - 1; i++) {
        acc += box.arr[i].w;
        split = i + 1;
        if (acc >= half) break;
      }
      boxes.splice(bestIdx, 1, makeBox(box.arr.slice(0, split)), makeBox(box.arr.slice(split)));
    }

    const pal = new Uint8Array(256 * 3);
    let idx = 0;
    for (const [r, g, b] of PINNED) {
      pal[idx * 3] = r; pal[idx * 3 + 1] = g; pal[idx * 3 + 2] = b;
      idx++;
    }
    for (let i = 0; i < boxes.length && idx < MAX_COLORS; i++) {
      const arr = boxes[i].arr;
      let sr = 0, sg = 0, sb = 0, sw = 0;
      for (let j = 0; j < arr.length; j++) {
        const x = arr[j];
        sr += x.r * x.w; sg += x.g * x.w; sb += x.b * x.w; sw += x.w;
      }
      pal[idx * 3] = Math.round(sr / sw);
      pal[idx * 3 + 1] = Math.round(sg / sw);
      pal[idx * 3 + 2] = Math.round(sb / sw);
      idx++;
    }
    return { pal, count: idx };
  }

  // Quantize RGBA frame with edge-aware 4x4 Bayer dithering and lazy 18-bit (6-6-6) nearest-color cache:
  // skips dithering on high-contrast edges (text, numbers, borders) so typography stays razor-sharp,
  // while dithering smooth gradients (radial glow and GIF shading) to eliminate banding.
  function quantizeFrame(rgba, width, height, pal, palCount, lut) {
    const out = new Uint8Array(width * height);
    const spread = 12, rowStride = width << 2;
    let p = 0, idx = 0;
    for (let y = 0; y < height; y++) {
      const row = (y & 3) << 2;
      for (let x = 0; x < width; x++, p += 4, idx++) {
        const r0 = rgba[p], g0 = rgba[p + 1], b0 = rgba[p + 2];
        let sharp = false;
        if (x > 0 && y > 0) {
          const lum = r0 * 2 + g0 * 5 + b0;
          const lL = rgba[p - 4] * 2 + rgba[p - 3] * 5 + rgba[p - 2];
          const lU = rgba[p - rowStride] * 2 + rgba[p - rowStride + 1] * 5 + rgba[p - rowStride + 2];
          if (Math.abs(lum - lL) > 192 || Math.abs(lum - lU) > 192) sharp = true;
        }
        const d = sharp ? 0 : BAYER4[row | (x & 3)] * spread;
        let r = r0 + d, g = g0 + d, b = b0 + d;
        r = r < 0 ? 0 : r > 255 ? 255 : r | 0;
        g = g < 0 ? 0 : g > 255 ? 255 : g | 0;
        b = b < 0 ? 0 : b > 255 ? 255 : b | 0;
        const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
        let c = lut[key];
        if (c === -1) {
          const rq = (r & 0xfc) | (r >> 6);
          const gq = (g & 0xfc) | (g >> 6);
          const bq = (b & 0xfc) | (b >> 6);
          let best = 0, bestD = 1e9;
          for (let i = 0; i < palCount; i++) {
            const dr = rq - pal[i * 3], dg = gq - pal[i * 3 + 1], db = bq - pal[i * 3 + 2];
            const dist = dr * dr * 2 + dg * dg * 4 + db * db;
            if (dist < bestD) { bestD = dist; best = i; if (!dist) break; }
          }
          lut[key] = c = best;
        }
        out[idx] = c;
      }
    }
    return out;
  }

  // Standard GIF LZW encoder (minCodeSize = 8)
  function lzwEncode(indices, dict) {
    const minBits = 8, clearCode = 256, eoiCode = 257;
    const out = [minBits];
    const sub = new Uint8Array(256);
    let subLen = 0, bitBuf = 0, bitCnt = 0;

    const flushSub = () => {
      if (!subLen) return;
      out.push(subLen);
      for (let i = 0; i < subLen; i++) out.push(sub[i]);
      subLen = 0;
    };
    const emit = (code, bits) => {
      bitBuf |= code << bitCnt;
      bitCnt += bits;
      while (bitCnt >= 8) {
        sub[subLen++] = bitBuf & 255;
        if (subLen === 255) flushSub();
        bitBuf >>= 8;
        bitCnt -= 8;
      }
    };

    const resetDict = () => dict.fill(-1);
    let codeSize = minBits + 1, nextCode = eoiCode + 1;
    resetDict();
    emit(clearCode, codeSize);

    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i], key = (prefix << 8) | k;
      const found = dict[key];
      if (found !== -1) {
        prefix = found;
      } else {
        emit(prefix, codeSize);
        if (nextCode < 4096) {
          dict[key] = nextCode++;
          if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
        } else {
          emit(clearCode, codeSize);
          resetDict();
          codeSize = minBits + 1;
          nextCode = eoiCode + 1;
        }
        prefix = k;
      }
    }
    emit(prefix, codeSize);
    emit(eoiCode, codeSize);
    if (bitCnt > 0) sub[subLen++] = bitBuf & 255;
    flushSub();
    out.push(0); // block terminator
    return out;
  }

  function encode(width, height, framesRgba, delayCs = 8) {
    const { pal, count: palCount } = buildAdaptivePalette(framesRgba);
    const lut = new Int16Array(262144);
    lut.fill(-1);
    const dict = new Int32Array(4096 * 256);

    const bytes = [];
    const pushStr = (s) => { for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i)); };
    const push16 = (v) => { bytes.push(v & 255, (v >> 8) & 255); };

    // Header + Logical Screen Descriptor (Global Color Table: 256 colors -> 0xF7)
    pushStr("GIF89a");
    push16(width);
    push16(height);
    bytes.push(0xf7, 0, 0);
    for (let i = 0; i < pal.length; i++) bytes.push(pal[i]);

    // NETSCAPE2.0 Application Extension (infinite loop)
    bytes.push(0x21, 0xff, 11);
    pushStr("NETSCAPE2.0");
    bytes.push(3, 1, 0, 0, 0);

    let prev = null;
    for (let f = 0; f < framesRgba.length; f++) {
      const cur = quantizeFrame(framesRgba[f], width, height, pal, palCount, lut);
      let x0 = 0, y0 = 0, bw = width, bh = height, payload = cur, useTrans = false;

      if (prev) {
        let minX = width, minY = height, maxX = -1, maxY = -1;
        for (let y = 0; y < height; y++) {
          const row = y * width;
          for (let x = 0; x < width; x++) {
            if (cur[row + x] !== prev[row + x]) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX < minX) {
          // Identical frame: emit a 1x1 transparent patch
          x0 = 0; y0 = 0; bw = 1; bh = 1;
          payload = new Uint8Array([TRANS]);
          useTrans = true;
        } else {
          x0 = minX; y0 = minY; bw = maxX - minX + 1; bh = maxY - minY + 1;
          payload = new Uint8Array(bw * bh);
          for (let y = 0; y < bh; y++) {
            const srcRow = (y0 + y) * width + x0;
            const dstRow = y * bw;
            for (let x = 0; x < bw; x++) {
              const v = cur[srcRow + x];
              payload[dstRow + x] = v === prev[srcRow + x] ? TRANS : v;
            }
          }
          useTrans = true;
        }
      }
      prev = cur;

      // Graphic Control Extension: disposal = 1 (do not dispose) -> 0x04; + 0x01 if transparent
      bytes.push(0x21, 0xf9, 4, useTrans ? 0x05 : 0x04);
      push16(delayCs);
      bytes.push(useTrans ? TRANS : 0, 0);
      // Image Descriptor
      bytes.push(0x2c);
      push16(x0); push16(y0); push16(bw); push16(bh);
      bytes.push(0);
      const lzw = lzwEncode(payload, dict);
      for (let i = 0; i < lzw.length; i++) bytes.push(lzw[i]);
    }
    bytes.push(0x3b); // Trailer
    return new Uint8Array(bytes);
  }

  return { encode };
})();
