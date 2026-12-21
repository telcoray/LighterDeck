"use strict";
// Minimal zero-dependency GIF89a encoder for animated LighterDeck PnL cards.
// Uses a 256-color palette tailored to LighterDeck's dark obsidian/slate/emerald/coral/amber colors
// so text stays razor-sharp and radial glows stay smooth without heavy quantization cost.
const PnlGif = (() => {
  // Build a 256-entry RGB palette:
  // - 6x6x6 uniform color cube (216 colors) for full coverage of any antialiased/accent pixel
  // - 40 custom high-precision entries for our dark obsidian background, emerald/coral glow ramps, and crisp text
  function buildPalette() {
    const pal = new Uint8Array(256 * 3);
    let idx = 0;
    const add = (r, g, b) => { pal[idx * 3] = r; pal[idx * 3 + 1] = g; pal[idx * 3 + 2] = b; idx++; };
    // 6x6x6 cube (0..215)
    const steps = [0, 51, 102, 153, 204, 255];
    for (let r = 0; r < 6; r++)
      for (let g = 0; g < 6; g++)
        for (let b = 0; b < 6; b++) add(steps[r], steps[g], steps[b]);
    // Dark obsidian / slate ramp (12 entries)
    for (let i = 0; i < 12; i++) {
      const t = i / 11;
      add(Math.round(8 + t * 28), Math.round(11 + t * 34), Math.round(16 + t * 44));
    }
    // Emerald glow ramp over #0a0f16 (8 entries)
    for (let i = 0; i < 8; i++) {
      const t = (i + 1) / 8;
      add(Math.round(10 + t * (43 - 10)), Math.round(15 + t * (217 - 15)), Math.round(22 + t * (164 - 22)));
    }
    // Coral red glow ramp over #0a0f16 (8 entries)
    for (let i = 0; i < 8; i++) {
      const t = (i + 1) / 8;
      add(Math.round(10 + t * (242 - 10)), Math.round(15 + t * (84 - 15)), Math.round(22 + t * (109 - 22)));
    }
    // Cool slate text ramp + exact brand accents (12 entries -> total 256)
    const extras = [
      [197, 208, 220], [228, 230, 234], [230, 237, 243], [142, 165, 190],
      [96, 118, 142], [58, 74, 94], [232, 177, 74], [140, 108, 48],
      [88, 166, 255], [46, 88, 140], [43, 217, 164], [242, 84, 109],
    ];
    for (const [r, g, b] of extras) add(r, g, b);
    return pal;
  }

  const PAL = buildPalette();
  // Fast 15-bit RGB (5-5-5) lookup table -> palette index (32 KB, computed lazily once)
  let LUT = null;
  function getLut() {
    if (LUT) return LUT;
    LUT = new Uint8Array(32768);
    for (let r5 = 0; r5 < 32; r5++) {
      const r = (r5 << 3) | (r5 >> 2);
      for (let g5 = 0; g5 < 32; g5++) {
        const g = (g5 << 3) | (g5 >> 2);
        for (let b5 = 0; b5 < 32; b5++) {
          const b = (b5 << 3) | (b5 >> 2);
          let best = 0, bestD = 1e9;
          for (let i = 0; i < 256; i++) {
            const dr = r - PAL[i * 3], dg = g - PAL[i * 3 + 1], db = b - PAL[i * 3 + 2];
            const d = dr * dr * 2 + dg * dg * 4 + db * db;
            if (d < bestD) { bestD = d; best = i; if (!d) break; }
          }
          LUT[(r5 << 10) | (g5 << 5) | b5] = best;
        }
      }
    }
    return LUT;
  }

  function quantize(rgba) {
    const lut = getLut(), n = rgba.length >> 2, out = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      out[i] = lut[((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3)];
    }
    return out;
  }

  // Standard GIF LZW encoder (minCodeSize = 8)
  function lzwEncode(indices) {
    const minBits = 8, clearCode = 256, eoiCode = 257;
    const out = [minBits];
    let sub = new Uint8Array(256), subLen = 0;
    let bitBuf = 0, bitCnt = 0;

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

    const dict = new Int32Array(4096 * 256);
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
    if (bitCnt > 0) { sub[subLen++] = bitBuf & 255; }
    flushSub();
    out.push(0); // block terminator
    return out;
  }

  function encode(width, height, framesRgba, delayCs = 8) {
    const bytes = [];
    const pushStr = (s) => { for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i)); };
    const push16 = (v) => { bytes.push(v & 255, (v >> 8) & 255); };

    // Header + Logical Screen Descriptor (Global Color Table: 256 colors -> 0xF7)
    pushStr("GIF89a");
    push16(width);
    push16(height);
    bytes.push(0xf7, 0, 0);
    for (let i = 0; i < PAL.length; i++) bytes.push(PAL[i]);

    // NETSCAPE2.0 Application Extension (infinite loop)
    bytes.push(0x21, 0xff, 11);
    pushStr("NETSCAPE2.0");
    bytes.push(3, 1, 0, 0, 0);

    for (const rgba of framesRgba) {
      // Graphic Control Extension
      bytes.push(0x21, 0xf9, 4, 0);
      push16(delayCs);
      bytes.push(0, 0);
      // Image Descriptor
      bytes.push(0x2c);
      push16(0); push16(0); push16(width); push16(height);
      bytes.push(0);
      const lzw = lzwEncode(quantize(rgba));
      for (let i = 0; i < lzw.length; i++) bytes.push(lzw[i]);
    }
    bytes.push(0x3b); // Trailer
    return new Uint8Array(bytes);
  }

  return { encode };
})();
