// public/qr.js — generator QR code kecil tertanam (byte mode, ECC level M,
// versi 1-10). Sengaja lokal di browser: secret TOTP tidak boleh dikirim ke
// API QR pihak ketiga mana pun. Tanpa dependency, tanpa CDN.
// API: QRCode.matrix(text) -> array baris, tiap sel 0/1 (tanpa quiet zone).
(function (global) {
  'use strict';

  // Tabel per versi (index 0 = versi 1), ECC level M.
  var TOTAL_CW = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
  var EC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  var NUM_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  var BYTE_CAPACITY = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
  var ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0];
  var VERSION_INFO = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };

  // ---------- GF(256) ----------
  var EXP = new Array(512), LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x; LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();
  function gfMul(a, b) { return (a && b) ? EXP[LOG[a] + LOG[b]] : 0; }

  function rsGenerator(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= gfMul(poly[j], EXP[i]);       // * alpha^i
        next[j + 1] ^= poly[j];                  // * x
      }
      poly = next;
    }
    return poly; // koefisien pangkat naik, poly[degree] = 1
  }

  function rsEcc(data, degree) {
    var gen = rsGenerator(degree);
    var res = new Array(degree).fill(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ res.shift();
      res.push(0);
      for (var j = 0; j < degree; j++) {
        res[j] ^= gfMul(gen[degree - 1 - j], factor);
      }
    }
    return res;
  }

  // ---------- bitstream ----------
  function BitBuffer() { this.bits = []; }
  BitBuffer.prototype.put = function (val, len) {
    for (var i = len - 1; i >= 0; i--) this.bits.push((val >>> i) & 1);
  };

  function encodeData(bytes, version) {
    var totalData = TOTAL_CW[version - 1] -
      EC_PER_BLOCK[version - 1] * NUM_BLOCKS[version - 1];
    var bb = new BitBuffer();
    bb.put(0x4, 4); // mode byte
    bb.put(bytes.length, version <= 9 ? 8 : 16);
    bytes.forEach(function (b) { bb.put(b, 8); });
    var capBits = totalData * 8;
    bb.put(0, Math.min(4, capBits - bb.bits.length)); // terminator
    while (bb.bits.length % 8) bb.bits.push(0);
    var pads = [0xec, 0x11], pi = 0;
    while (bb.bits.length < capBits) { bb.put(pads[pi++ % 2], 8); }
    var cw = [];
    for (var i = 0; i < bb.bits.length; i += 8) {
      var v = 0;
      for (var j = 0; j < 8; j++) v = (v << 1) | bb.bits[i + j];
      cw.push(v);
    }
    return cw;
  }

  function interleave(dataCw, version) {
    var blocks = NUM_BLOCKS[version - 1];
    var ecLen = EC_PER_BLOCK[version - 1];
    var shortLen = Math.floor(dataCw.length / blocks);
    var numLong = dataCw.length - shortLen * blocks;
    var dataBlocks = [], ecBlocks = [], pos = 0;
    for (var i = 0; i < blocks; i++) {
      var len = shortLen + (i >= blocks - numLong ? 1 : 0);
      var block = dataCw.slice(pos, pos + len); pos += len;
      dataBlocks.push(block);
      ecBlocks.push(rsEcc(block, ecLen));
    }
    var out = [];
    var maxLen = shortLen + (numLong ? 1 : 0);
    for (var c = 0; c < maxLen; c++) {
      for (var b = 0; b < blocks; b++) {
        if (c < dataBlocks[b].length) out.push(dataBlocks[b][c]);
      }
    }
    for (var e = 0; e < ecLen; e++) {
      for (var b2 = 0; b2 < blocks; b2++) out.push(ecBlocks[b2][e]);
    }
    return out;
  }

  // ---------- matriks ----------
  function buildMatrix(version, codewords, mask) {
    var size = version * 4 + 17;
    var m = [], fn = [];
    for (var i = 0; i < size; i++) {
      m.push(new Array(size).fill(0));
      fn.push(new Array(size).fill(false));
    }
    function set(x, y, v) { m[y][x] = v; fn[y][x] = true; }

    // timing
    for (var t = 0; t < size; t++) {
      set(t, 6, t % 2 === 0 ? 1 : 0);
      set(6, t, t % 2 === 0 ? 1 : 0);
    }
    // finder + separator
    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var x = cx + dx, y = cy + dy;
          if (x < 0 || x >= size || y < 0 || y >= size) continue;
          var d = Math.max(Math.abs(dx), Math.abs(dy));
          set(x, y, (d !== 2 && d !== 4) ? 1 : 0);
        }
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);

    // alignment
    var centers = ALIGN[version - 1];
    centers.forEach(function (cy) {
      centers.forEach(function (cx) {
        // lewati hanya yang tumpang tindih finder pattern
        if ((cx < 9 && cy < 9) || (cx > size - 10 && cy < 9) ||
            (cx < 9 && cy > size - 10)) return;
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) {
            var d = Math.max(Math.abs(dx), Math.abs(dy));
            set(cx + dx, cy + dy, d !== 1 ? 1 : 0);
          }
        }
      });
    });

    // format info (cadangkan dulu, isi setelah mask dipilih)
    reserveFormat(m, fn, size);
    // version info
    if (version >= 7) {
      var bits = VERSION_INFO[version];
      for (var vi = 0; vi < 18; vi++) {
        var bit = (bits >>> vi) & 1;
        set(Math.floor(vi / 3), vi % 3 + size - 11, bit);
        set(vi % 3 + size - 11, Math.floor(vi / 3), bit);
      }
    }

    // data zigzag
    var bitsArr = [];
    codewords.forEach(function (cw) {
      for (var b = 7; b >= 0; b--) bitsArr.push((cw >>> b) & 1);
    });
    for (var r = 0; r < REMAINDER_BITS[version - 1]; r++) bitsArr.push(0);

    var idx = 0, upward = true;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        var y = upward ? size - 1 - vert : vert;
        for (var dx = 0; dx < 2; dx++) {
          var x = right - dx;
          if (!fn[y][x]) {
            var bit = idx < bitsArr.length ? bitsArr[idx++] : 0;
            if (maskBit(mask, x, y)) bit ^= 1;
            m[y][x] = bit;
          }
        }
      }
      upward = !upward;
    }

    drawFormat(m, size, mask);
    return m;
  }

  function reserveFormat(m, fn, size) {
    var i;
    for (i = 0; i < 9; i++) { fn[8][i] = true; fn[i][8] = true; }
    for (i = 0; i < 8; i++) { fn[8][size - 1 - i] = true; fn[size - 1 - i][8] = true; }
    m[size - 8][8] = 1; fn[size - 8][8] = true; // dark module
  }

  function formatBits(mask) {
    var data = mask; // ECC M = 00, jadi data = 00 || mask
    var d = data << 10, g = 0x537;
    for (var i = 14; i >= 10; i--) {
      if ((d >>> i) & 1) d ^= g << (i - 10);
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function drawFormat(m, size, mask) {
    // m[y][x]; penempatan format info sesuai spek (dua salinan).
    var bits = formatBits(mask);
    function bit(i) { return (bits >>> i) & 1; }
    var i;
    for (i = 0; i <= 5; i++) m[i][8] = bit(i);
    m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
    for (i = 9; i < 15; i++) m[8][14 - i] = bit(i);
    for (i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
    for (i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
    m[size - 8][8] = 1; // dark module
  }

  function maskBit(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: return ((x * y) % 2 + (x * y) % 3) === 0;
      case 6: return (((x * y) % 2 + (x * y) % 3) % 2) === 0;
      case 7: return (((x + y) % 2 + (x * y) % 3) % 2) === 0;
    }
    return false;
  }

  // ---------- penalty (pemilihan mask) ----------
  function penalty(m) {
    var size = m.length, score = 0, x, y, run, color, i;
    // aturan 1: run >= 5 sewarna
    function runScore(line) {
      var s = 0, r = 1;
      for (var i = 1; i < line.length; i++) {
        if (line[i] === line[i - 1]) r++;
        else { if (r >= 5) s += r - 2; r = 1; }
      }
      if (r >= 5) s += r - 2;
      return s;
    }
    for (y = 0; y < size; y++) {
      score += runScore(m[y]);
      var col = [];
      for (x = 0; x < size; x++) col.push(m[x][y]);
      score += runScore(col);
    }
    // aturan 2: blok 2x2 sewarna
    for (y = 0; y < size - 1; y++) {
      for (x = 0; x < size - 1; x++) {
        if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] &&
            m[y][x] === m[y + 1][x + 1]) score += 3;
      }
    }
    // aturan 3: pola mirip finder 1:1:3:1:1 dengan ruang kosong
    var pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    var pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    function patScore(line) {
      var s = 0;
      for (var i = 0; i + 11 <= line.length; i++) {
        var ok1 = true, ok2 = true;
        for (var j = 0; j < 11; j++) {
          if (line[i + j] !== pat1[j]) ok1 = false;
          if (line[i + j] !== pat2[j]) ok2 = false;
        }
        if (ok1 || ok2) s += 40;
      }
      return s;
    }
    for (y = 0; y < size; y++) {
      score += patScore(m[y]);
      var col2 = [];
      for (x = 0; x < size; x++) col2.push(m[x][y]);
      score += patScore(col2);
    }
    // aturan 4: proporsi modul gelap
    var dark = 0;
    for (y = 0; y < size; y++) for (x = 0; x < size; x++) dark += m[y][x];
    var percent = dark * 100 / (size * size);
    score += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return score;
  }

  function matrix(text) {
    var bytes = [];
    var utf8 = unescape(encodeURIComponent(text));
    for (var i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i));
    var version = 0;
    for (var v = 1; v <= 10; v++) {
      if (bytes.length <= BYTE_CAPACITY[v - 1]) { version = v; break; }
    }
    if (!version) throw new Error('teks terlalu panjang untuk QR versi 10-M');
    var codewords = interleave(encodeData(bytes, version), version);
    var best = null, bestScore = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      var m = buildMatrix(version, codewords, mask);
      var s = penalty(m);
      if (s < bestScore) { bestScore = s; best = m; }
    }
    return best;
  }

  global.QRCode = { matrix: matrix };
})(typeof window !== 'undefined' ? window : globalThis);
