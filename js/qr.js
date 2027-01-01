/* PhoneView QR encoder - self-contained, no CDN.
 * Byte mode, error-correction level M, versions 1-10 (up to 213 bytes),
 * fixed mask 0 (valid per spec; format bits declare it). Enough for the
 * pairing payload {"server":"wss://...","room":"ABC123"}.
 * Written for this project; algorithm follows ISO/IEC 18004 structure.
 * API: PhoneViewQR.encode(text) -> {size, modules[y][x] booleans}
 *      PhoneViewQR.draw(canvas, text, pixelSize)
 */
(function (global) {
  'use strict';

  // [version, totalCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...], alignmentCenters, remainderBits]
  var TABLE = [
    [1, 26, 10, [[1, 16]], [], 0],
    [2, 44, 16, [[1, 28]], [6, 18], 7],
    [3, 70, 26, [[1, 44]], [6, 22], 7],
    [4, 100, 18, [[2, 32]], [6, 26], 7],
    [5, 134, 24, [[2, 43]], [6, 30], 7],
    [6, 172, 16, [[4, 27]], [6, 34], 7],
    [7, 196, 18, [[4, 31]], [6, 22, 38], 0],
    [8, 242, 22, [[2, 38], [2, 39]], [6, 24, 42], 0],
    [9, 292, 22, [[3, 36], [2, 37]], [6, 26, 46], 0],
    [10, 346, 26, [[4, 43], [1, 44]], [6, 28, 50], 0]
  ];

  // GF(256) tables, primitive polynomial x^8+x^4+x^3+x^2+1 (0x11D), generator 2.
  var EXP = new Array(512), LOG = new Array(256);
  (function () {
    var x = 1, i;
    for (i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D; }
    for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  function gfMul(a, b) { return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]]; }

  function rsGenerator(degree) {
    var poly = [1], i, j, next;
    for (i = 0; i < degree; i++) {
      next = new Array(poly.length + 1);
      for (j = 0; j < next.length; j++) next[j] = 0;
      for (j = 0; j < poly.length; j++) {
        next[j] ^= gfMul(poly[j], EXP[i]); // multiply by alpha^i
        next[j + 1] ^= poly[j];            // multiply by x
      }
      poly = next;
    }
    return poly; // coefficients, lowest degree first, leading coeff last (=1)
  }
  function rsRemainder(data, gen) {
    var degree = gen.length - 1, result = [], i, j, factor;
    for (i = 0; i < degree; i++) result.push(0);
    for (i = 0; i < data.length; i++) {
      factor = data[i] ^ result.shift();
      result.push(0);
      // gen is lowest-degree first; the register is highest-degree first.
      for (j = 0; j < degree; j++) result[j] ^= gfMul(gen[degree - 1 - j], factor);
    }
    return result;
  }

  function utf8Bytes(str) {
    var bytes = [], i, c;
    for (i = 0; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) { bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F)); }
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        var cp = 0x10000 + ((c - 0xD800) << 10) + (str.charCodeAt(++i) - 0xDC00);
        bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return bytes;
  }

  function dataCapacityBytes(row) {
    var dataCw = 0, i;
    for (i = 0; i < row[3].length; i++) dataCw += row[3][i][0] * row[3][i][1];
    var headerBits = row[0] >= 10 ? 20 : 12; // mode(4) + length(8 or 16)
    return Math.floor((dataCw * 8 - headerBits) / 8);
  }

  function buildCodewords(bytes, row) {
    var version = row[0], ecLen = row[2], groups = row[3];
    var dataCw = 0, i, j;
    for (i = 0; i < groups.length; i++) dataCw += groups[i][0] * groups[i][1];
    var bits = [];
    function push(val, len) { for (var k = len - 1; k >= 0; k--) bits.push((val >>> k) & 1); }
    push(0x4, 4);                              // byte mode
    push(bytes.length, version >= 10 ? 16 : 8);
    for (i = 0; i < bytes.length; i++) push(bytes[i], 8);
    var capacity = dataCw * 8;
    push(0, Math.min(4, capacity - bits.length)); // terminator
    while (bits.length % 8) bits.push(0);
    var pad = [0xEC, 0x11], p = 0;
    while (bits.length < capacity) { push(pad[p % 2], 8); p++; }
    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0; for (j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    // Split into blocks, compute EC, interleave data then EC.
    var blocks = [], offset = 0, gen = rsGenerator(ecLen);
    for (i = 0; i < groups.length; i++) {
      for (j = 0; j < groups[i][0]; j++) {
        var block = data.slice(offset, offset + groups[i][1]);
        offset += groups[i][1];
        blocks.push({ data: block, ec: rsRemainder(block, gen) });
      }
    }
    var out = [], maxLen = 0;
    blocks.forEach(function (b) { maxLen = Math.max(maxLen, b.data.length); });
    for (i = 0; i < maxLen; i++) blocks.forEach(function (b) { if (i < b.data.length) out.push(b.data[i]); });
    for (i = 0; i < ecLen; i++) blocks.forEach(function (b) { out.push(b.ec[i]); });
    return out;
  }

  function encode(text) {
    var bytes = utf8Bytes(String(text)), row = null, i;
    for (i = 0; i < TABLE.length; i++) {
      if (bytes.length <= dataCapacityBytes(TABLE[i])) { row = TABLE[i]; break; }
    }
    if (!row) throw new Error('QR payload too long: ' + bytes.length + ' bytes (max 213)');
    var version = row[0], size = version * 4 + 17;
    var modules = [], isFunc = [], x, y;
    for (y = 0; y < size; y++) {
      modules.push(new Array(size).fill(false));
      isFunc.push(new Array(size).fill(false));
    }
    function setFunc(px, py, val) {
      if (px >= 0 && px < size && py >= 0 && py < size) { modules[py][px] = !!val; isFunc[py][px] = true; }
    }
    // Timing patterns
    for (i = 0; i < size; i++) { setFunc(i, 6, i % 2 === 0); setFunc(6, i, i % 2 === 0); }
    // Finder patterns with separators
    function finder(cx, cy) {
      var dx, dy, dist;
      for (dy = -4; dy <= 4; dy++) for (dx = -4; dx <= 4; dx++) {
        dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    // Alignment patterns
    var centers = row[4];
    centers.forEach(function (cy) {
      centers.forEach(function (cx) {
        var skip = (cx === centers[0] && cy === centers[0]) ||
                   (cx === centers[0] && cy === centers[centers.length - 1]) ||
                   (cx === centers[centers.length - 1] && cy === centers[0]);
        if (skip) return;
        for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
          setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      });
    });
    // Reserve format info areas (values drawn after data)
    for (i = 0; i < 6; i++) { setFunc(8, i, false); setFunc(i, 8, false); }
    setFunc(8, 7, false); setFunc(8, 8, false); setFunc(7, 8, false);
    for (i = 0; i < 8; i++) setFunc(size - 1 - i, 8, false);
    for (i = 0; i < 7; i++) setFunc(8, size - 7 + i, false);
    setFunc(8, size - 8, true); // dark module
    // Version info (version >= 7)
    if (version >= 7) {
      var rem = version, k;
      for (k = 0; k < 12; k++) rem = (rem << 1) ^ (((rem >>> 11) & 1) ? 0x1F25 : 0);
      var vbits = (version << 12) | rem;
      for (i = 0; i < 18; i++) {
        var bit = ((vbits >>> i) & 1) !== 0;
        setFunc(size - 11 + (i % 3), Math.floor(i / 3), bit);
        setFunc(Math.floor(i / 3), size - 11 + (i % 3), bit);
      }
    }
    // Data placement, mask 0: flip when (x + y) even
    var codewords = buildCodewords(bytes, row);
    var allBits = [];
    codewords.forEach(function (b) { for (var k = 7; k >= 0; k--) allBits.push((b >>> k) & 1); });
    for (i = 0; i < row[5]; i++) allBits.push(0);
    var idx = 0, right, vert, j;
    for (right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (vert = 0; vert < size; vert++) {
        for (j = 0; j < 2; j++) {
          x = right - j;
          var upward = ((right + 1) & 2) === 0;
          y = upward ? size - 1 - vert : vert;
          if (!isFunc[y][x]) {
            var bit2 = idx < allBits.length ? allBits[idx++] : 0;
            if ((x + y) % 2 === 0) bit2 ^= 1;
            modules[y][x] = bit2 === 1;
          }
        }
      }
    }
    // Format info: level M indicator = 00, mask = 0 -> data bits 00000
    var fdata = 0, frem = fdata;
    for (i = 0; i < 10; i++) frem = (frem << 1) ^ (((frem >>> 9) & 1) ? 0x537 : 0);
    var fbits = ((fdata << 10) | frem) ^ 0x5412;
    function fbit(n) { return ((fbits >>> n) & 1) !== 0; }
    for (i = 0; i < 6; i++) setFunc(8, i, fbit(i));
    setFunc(8, 7, fbit(6)); setFunc(8, 8, fbit(7)); setFunc(7, 8, fbit(8));
    for (i = 9; i < 15; i++) setFunc(14 - i, 8, fbit(i));
    for (i = 0; i < 8; i++) setFunc(size - 1 - i, 8, fbit(i));
    for (i = 8; i < 15; i++) setFunc(8, size - 15 + i, fbit(i));
    setFunc(8, size - 8, true);
    return { version: version, size: size, modules: modules };
  }

  function draw(canvas, text, pixelSize) {
    var qr = encode(text), quiet = 4, total = qr.size + quiet * 2;
    var scale = Math.max(1, Math.floor((pixelSize || 264) / total));
    canvas.width = total * scale; canvas.height = total * scale;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    for (var y = 0; y < qr.size; y++) for (var x = 0; x < qr.size; x++) {
      if (qr.modules[y][x]) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
    }
    return qr;
  }

  var api = { encode: encode, draw: draw };
  global.PhoneViewQR = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
