(function (root) {
  'use strict';

  // EC level M specs for versions 1..10: [ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
  const EC_M = [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44]
  ];
  const ALIGN_POS = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
  ];

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsDivisor(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(data, divisor) {
    const res = new Array(divisor.length - 1).fill(0);
    for (const b of data) {
      const factor = b ^ res.shift();
      res.push(0);
      for (let i = 0; i < res.length; i++) res[i] ^= gfMul(divisor[i + 1], factor);
    }
    return res;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    return Array.from(Buffer.from(str, 'utf8'));
  }

  function bchFormat(data) {
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function bchVersion(version) {
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
    }
    return (version << 12) | rem;
  }

  function makeMatrix(version, dataCodewords) {
    const size = version * 4 + 17;
    const m = Array.from({ length: size }, () => new Array(size).fill(null));
    const set = (x, y, val) => { if (x >= 0 && x < size && y >= 0 && y < size) m[y][x] = val; };

    function finder(cx, cy) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          set(cx + dx, cy + dy, dist !== 2 && dist !== 4 ? 1 : 0);
        }
      }
    }
    finder(3, 3);
    finder(size - 4, 3);
    finder(3, size - 4);

    for (let i = 8; i < size - 8; i++) {
      if (m[6][i] === null) m[6][i] = i % 2 === 0 ? 1 : 0;
      if (m[i][6] === null) m[i][6] = i % 2 === 0 ? 1 : 0;
    }

    const pos = ALIGN_POS[version];
    for (const cy of pos) {
      for (const cx of pos) {
        if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1 ? 1 : 0);
          }
        }
      }
    }

    // Reserve format info areas
    for (let i = 0; i < 9; i++) {
      if (m[8][i] === null) m[8][i] = 0;
      if (m[i][8] === null) m[i][8] = 0;
    }
    for (let i = 0; i < 8; i++) {
      if (m[8][size - 1 - i] === null) m[8][size - 1 - i] = 0;
      if (m[size - 1 - i][8] === null) m[size - 1 - i][8] = 0;
    }
    m[size - 8][8] = 1; // dark module

    if (version >= 7) {
      for (let i = 0; i < 18; i++) {
        if (m[Math.floor(i / 3)][size - 11 + (i % 3)] === null) m[Math.floor(i / 3)][size - 11 + (i % 3)] = 0;
        if (m[size - 11 + (i % 3)][Math.floor(i / 3)] === null) m[size - 11 + (i % 3)][Math.floor(i / 3)] = 0;
      }
    }

    // Place data bits in zigzag
    let bitIdx = 0;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        const y = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          if (m[y][x] !== null) continue;
          const bit = (dataCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          m[y][x] = bit;
          bitIdx++;
        }
      }
      upward = !upward;
    }
    return m;
  }

  function applyMaskAndFormat(m, version, mask) {
    const size = m.length;
    const out = m.map((row) => row.slice());
    const reserved = Array.from({ length: size }, (_, y) =>
      Array.from({ length: size }, (_, x) => m[y][x] !== null)
    );
    const fn = buildFunctionMap(version);

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!fn[y][x]) {
          let inv = false;
          switch (mask) {
            case 0: inv = (x + y) % 2 === 0; break;
            case 1: inv = y % 2 === 0; break;
            case 2: inv = x % 3 === 0; break;
            case 3: inv = (x + y) % 3 === 0; break;
            case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
            case 5: inv = ((x * y) % 2) + ((x * y) % 3) === 0; break;
            case 6: inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
            case 7: inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          }
          if (inv) out[y][x] ^= 1;
        }
      }
    }

    const bits = bchFormat(mask); // EC M => 00 bits prefix (data = 0..7)
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i < 15; i++) {
      let vx, vy, hx, hy;
      if (i < 6) { vx = 8; vy = i; }
      else if (i < 8) { vx = 8; vy = i + 1; }
      else { vx = 8; vy = size - 15 + i; }
      out[vy][vx] = bit(i);

      if (i < 8) hx = size - 1 - i;
      else if (i === 8) hx = 7;
      else hx = 14 - i;
      out[8][hx] = bit(i);
    }
    out[size - 8][8] = 1;

    if (version >= 7) {
      const vbits = bchVersion(version);
      for (let i = 0; i < 18; i++) {
        const b = (vbits >>> i) & 1;
        const row = Math.floor(i / 3);
        const col = size - 11 + (i % 3);
        out[row][col] = b;
        out[col][row] = b;
      }
    }
    return out;
  }

  let fnMapCache = {};
  function buildFunctionMap(version) {
    if (fnMapCache[version]) return fnMapCache[version];
    const size = version * 4 + 17;
    const map = Array.from({ length: size }, () => new Array(size).fill(false));
    const markRect = (x0, y0, w, h) => {
      for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) {
          if (x >= 0 && x < size && y >= 0 && y < size) map[y][x] = true;
        }
      }
    };
    markRect(0, 0, 9, 9);
    markRect(size - 8, 0, 8, 9);
    markRect(0, size - 8, 9, 8);
    markRect(size - 8, size - 8, 0, 0);
    // Bottom-left format copy area (col 8) already covered by markRect(0,size-8,9,8) rows size-8..size-1
    // Timing patterns
    markRect(6, 0, 1, size);
    markRect(0, 6, size, 1);
    const pos = ALIGN_POS[version];
    for (const cy of pos) {
      for (const cx of pos) {
        if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
        markRect(cx - 2, cy - 2, 5, 5);
      }
    }
    if (version >= 7) {
      markRect(size - 11, 0, 3, 6);
      markRect(0, size - 11, 6, 3);
    }
    fnMapCache[version] = map;
    return map;
  }

  function penalty(m) {
    const size = m.length;
    let score = 0;
    // Rule 1 rows & cols
    for (let axis = 0; axis < 2; axis++) {
      for (let i = 0; i < size; i++) {
        let runColor = -1;
        let runLen = 0;
        for (let j = 0; j < size; j++) {
          const c = axis === 0 ? m[i][j] : m[j][i];
          if (c === runColor) {
            runLen++;
            if (runLen === 5) score += 3;
            else if (runLen > 5) score += 1;
          } else {
            runColor = c;
            runLen = 1;
          }
        }
      }
    }
    // Rule 2 2x2 blocks
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = m[y][x];
        if (m[y][x + 1] === c && m[y + 1][x] === c && m[y + 1][x + 1] === c) score += 3;
      }
    }
    // Rule 3 finder-like patterns
    const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    for (let axis = 0; axis < 2; axis++) {
      for (let i = 0; i < size; i++) {
        for (let j = 0; j <= size - 11; j++) {
          let match1 = true, match2 = true;
          for (let k = 0; k < 11; k++) {
            const c = axis === 0 ? m[i][j + k] : m[j + k][i];
            if (c !== pat1[k]) match1 = false;
            if (c !== pat2[k]) match2 = false;
          }
          if (match1 || match2) score += 40;
        }
      }
    }
    // Rule 4 dark proportion
    let dark = 0;
    for (const row of m) for (const c of row) dark += c;
    const percent = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return score;
  }

  function encode(text) {
    const bytes = utf8Bytes(text);
    let version = 1;
    for (; version <= 10; version++) {
      const [, g1, d1, g2, d2] = EC_M[version];
      const capacity = (g1 * d1 + g2 * d2) * 8;
      const countBits = version <= 9 ? 8 : 16;
      if (4 + countBits + bytes.length * 8 <= capacity) break;
    }
    if (version > 10) throw new Error('二维码内容过长');

    const [ecLen, g1, d1, g2, d2] = EC_M[version];
    const dataCodewordsCount = g1 * d1 + g2 * d2;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(4, 4); // Byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
    const capacityBits = dataCodewordsCount * 8;
    for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    let padToggle = true;
    while (bits.length < capacityBits) {
      pushBits(padToggle ? 0xec : 0x11, 8);
      padToggle = !padToggle;
    }
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }

    // Split into blocks and compute RS parity
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < g1; i++) {
      blocks.push({ data: data.slice(offset, offset + d1), ec: null });
      offset += d1;
    }
    for (let i = 0; i < g2; i++) {
      blocks.push({ data: data.slice(offset, offset + d2), ec: null });
      offset += d2;
    }
    const divisor = rsDivisor(ecLen);
    for (const b of blocks) b.ec = rsRemainder(b.data, divisor);

    const interleaved = [];
    const maxDataLen = Math.max(d1, d2);
    for (let i = 0; i < maxDataLen; i++) {
      for (const b of blocks) if (i < b.data.length) interleaved.push(b.data[i]);
    }
    for (let i = 0; i < ecLen; i++) {
      for (const b of blocks) interleaved.push(b.ec[i]);
    }

    const base = makeMatrix(version, interleaved);
    let best = null;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = applyMaskAndFormat(base, version, mask);
      const s = penalty(candidate);
      if (s < bestScore) {
        bestScore = s;
        best = candidate;
      }
    }
    return best.map((row) => row.map((v) => v & 1));
  }

  function toCanvas(canvas, text, scale = 8, margin = 4) {
    const m = encode(text);
    const dim = (m.length + margin * 2) * scale;
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = '#111827';
    for (let y = 0; y < m.length; y++) {
      for (let x = 0; x < m.length; x++) {
        if (m[y][x]) ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
      }
    }
    return m.length;
  }

  root.QR = { encode, toCanvas };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.QR;
})(typeof window !== 'undefined' ? window : globalThis);
