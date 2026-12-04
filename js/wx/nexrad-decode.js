/*
 * nexrad-decode.js
 * Dependency-free decoders for NEXRAD Archive II (Level II) volumes:
 *   - bzip2 decompression (one or more concatenated streams)
 *   - Archive II volume header + LDM compressed record framing
 *   - Message 31 (generic digital radar data) radial parsing
 *   - Sweep packing + azimuth lookup tables for fast polar rendering
 *
 * Works in a Web Worker (importScripts), the main thread, or Node (require) for tests.
 */
(function (root) {
  'use strict';

  // ── bzip2 ──────────────────────────────────────────────────────────────────
  const BZ_MAX_GROUPS = 6;
  const BZ_MAX_ALPHA = 258;
  const BZ_MAX_CODE_LEN = 23;
  const BZ_MAX_SELECTORS = 18002;

  function ByteSink(initial) {
    this.buf = new Uint8Array(Math.max(4096, initial | 0));
    this.len = 0;
  }
  ByteSink.prototype.ensure = function (extra) {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  };
  ByteSink.prototype.result = function () {
    return this.buf.subarray(0, this.len);
  };

  function buildDecodeTables(lengths, alphaSize) {
    let minLen = 32, maxLen = 0;
    for (let i = 0; i < alphaSize; i++) {
      if (lengths[i] > maxLen) maxLen = lengths[i];
      if (lengths[i] < minLen) minLen = lengths[i];
    }
    const perm = new Int32Array(BZ_MAX_ALPHA);
    const base = new Int32Array(BZ_MAX_CODE_LEN + 2);
    const limit = new Int32Array(BZ_MAX_CODE_LEN + 2);
    let pp = 0;
    for (let i = minLen; i <= maxLen; i++) {
      for (let j = 0; j < alphaSize; j++) if (lengths[j] === i) perm[pp++] = j;
    }
    for (let i = 0; i < alphaSize; i++) base[lengths[i] + 1]++;
    for (let i = 1; i < base.length; i++) base[i] += base[i - 1];
    for (let i = 0; i < limit.length; i++) limit[i] = -1;
    let vec = 0;
    for (let i = minLen; i <= maxLen; i++) {
      vec += (base[i + 1] - base[i]);
      limit[i] = vec - 1;
      vec <<= 1;
    }
    for (let i = minLen + 1; i <= maxLen; i++) {
      base[i] = ((limit[i - 1] + 1) << 1) - base[i];
    }
    return { perm, base, limit, minLen, maxLen };
  }

  /**
   * Decompress one or more concatenated bzip2 streams.
   * @param {Uint8Array} src
   * @returns {Uint8Array}
   */
  function bunzip2(src) {
    const sink = new ByteSink(src.length * 5);
    let bytePos = 0;
    let bitBuf = 0;
    let bitCount = 0;
    let ll8 = null;
    let tt = null;
    let streams = 0;

    function readBits(n) {
      while (bitCount < n) {
        if (bytePos >= src.length) throw new Error('bzip2: unexpected end of data');
        bitBuf = (bitBuf << 8) | src[bytePos++];
        bitCount += 8;
      }
      bitCount -= n;
      const v = (bitBuf >>> bitCount) & ((1 << n) - 1);
      bitBuf &= (1 << bitCount) - 1;
      return v;
    }

    function decodeBlock(blockSizeMax) {
      if (readBits(1)) throw new Error('bzip2: randomised blocks are not supported');
      const origPtr = readBits(24);

      // Symbol map
      const used16 = readBits(16);
      const seqToUnseq = new Uint8Array(256);
      let nInUse = 0;
      for (let i = 0; i < 16; i++) {
        if (used16 & (0x8000 >> i)) {
          const bits16 = readBits(16);
          for (let j = 0; j < 16; j++) {
            if (bits16 & (0x8000 >> j)) seqToUnseq[nInUse++] = i * 16 + j;
          }
        }
      }
      if (nInUse === 0) throw new Error('bzip2: empty symbol map');
      const alphaSize = nInUse + 2;

      const nGroups = readBits(3);
      if (nGroups < 2 || nGroups > BZ_MAX_GROUPS) throw new Error('bzip2: bad group count');
      const nSelectors = readBits(15);
      if (nSelectors < 1) throw new Error('bzip2: bad selector count');
      const keepSelectors = Math.min(nSelectors, BZ_MAX_SELECTORS);
      const selectorMtf = new Uint8Array(keepSelectors);
      for (let i = 0; i < nSelectors; i++) {
        let j = 0;
        while (readBits(1)) {
          j++;
          if (j >= nGroups) throw new Error('bzip2: bad selector');
        }
        if (i < keepSelectors) selectorMtf[i] = j;
      }
      const pos = [0, 1, 2, 3, 4, 5];
      const selectors = new Uint8Array(keepSelectors);
      for (let i = 0; i < keepSelectors; i++) {
        let v = selectorMtf[i];
        const tmp = pos[v];
        while (v > 0) { pos[v] = pos[v - 1]; v--; }
        pos[0] = tmp;
        selectors[i] = tmp;
      }

      const tables = [];
      for (let t = 0; t < nGroups; t++) {
        const lengths = new Uint8Array(BZ_MAX_ALPHA);
        let curr = readBits(5);
        for (let i = 0; i < alphaSize; i++) {
          for (;;) {
            if (curr < 1 || curr > 20) throw new Error('bzip2: bad code length');
            if (!readBits(1)) break;
            if (!readBits(1)) curr++; else curr--;
          }
          lengths[i] = curr;
        }
        tables.push(buildDecodeTables(lengths, alphaSize));
      }

      const mtf = new Uint8Array(256);
      for (let i = 0; i < nInUse; i++) mtf[i] = seqToUnseq[i];
      const unzftab = new Int32Array(256);
      const EOB = nInUse + 1;
      let nblock = 0;
      let groupNo = -1;
      let groupPos = 0;
      let gPerm = null, gBase = null, gLimit = null, gMinLen = 0;
      let runAcc = 0;
      let runN = 0;

      for (;;) {
        if (groupPos === 0) {
          groupNo++;
          if (groupNo >= keepSelectors) throw new Error('bzip2: selector overflow');
          groupPos = 50;
          const tb = tables[selectors[groupNo]];
          gPerm = tb.perm; gBase = tb.base; gLimit = tb.limit; gMinLen = tb.minLen;
        }
        groupPos--;

        let zn = gMinLen;
        let zvec = readBits(zn);
        while (zvec > gLimit[zn]) {
          zn++;
          if (zn > 20) throw new Error('bzip2: bad huffman code');
          zvec = (zvec << 1) | readBits(1);
        }
        const sym = gPerm[zvec - gBase[zn]];

        if (sym <= 1) {
          if (runN === 0) { runN = 1; runAcc = 0; }
          runAcc += (sym + 1) * runN;
          runN <<= 1;
          if (runAcc > blockSizeMax) throw new Error('bzip2: run overflow');
          continue;
        }
        if (runN) {
          const uc = mtf[0];
          if (nblock + runAcc > blockSizeMax) throw new Error('bzip2: block overflow');
          unzftab[uc] += runAcc;
          ll8.fill(uc, nblock, nblock + runAcc);
          nblock += runAcc;
          runN = 0;
          runAcc = 0;
        }
        if (sym === EOB) break;

        const idx = sym - 1;
        const uc = mtf[idx];
        if (idx > 0) mtf.copyWithin(1, 0, idx);
        mtf[0] = uc;
        if (nblock >= blockSizeMax) throw new Error('bzip2: block overflow');
        unzftab[uc]++;
        ll8[nblock++] = uc;
      }

      if (origPtr >= nblock) throw new Error('bzip2: bad origPtr');

      const cftab = new Int32Array(257);
      for (let i = 0; i < 256; i++) cftab[i + 1] = cftab[i] + unzftab[i];
      for (let i = 0; i < nblock; i++) tt[cftab[ll8[i]]++] = i;

      // Inverse BWT + RLE1 decode straight into the sink.
      sink.ensure(nblock + 1024);
      let out = sink.buf;
      let olen = sink.len;
      let p = tt[origPtr];
      let last = -1;
      let run = 0;
      for (let k = 0; k < nblock; k++) {
        const b = ll8[p];
        p = tt[p];
        if (run === 4) {
          if (b) {
            if (olen + b > out.length) {
              sink.len = olen; sink.ensure(b + (nblock - k) + 1024); out = sink.buf;
            }
            out.fill(last, olen, olen + b);
            olen += b;
          }
          run = 0;
          last = -1;
          continue;
        }
        if (b === last) run++; else { last = b; run = 1; }
        if (olen >= out.length) {
          sink.len = olen; sink.ensure((nblock - k) + 1024); out = sink.buf;
        }
        out[olen++] = b;
      }
      sink.len = olen;
    }

    while (bytePos + 4 <= src.length) {
      bitBuf = 0;
      bitCount = 0;
      if (src[bytePos] !== 0x42 || src[bytePos + 1] !== 0x5a || src[bytePos + 2] !== 0x68) {
        if (streams) break; // trailing garbage after a valid stream
        throw new Error('bzip2: bad stream signature');
      }
      const level = src[bytePos + 3] - 0x30;
      if (level < 1 || level > 9) throw new Error('bzip2: bad block size');
      bytePos += 4;
      const blockSizeMax = level * 100000;
      if (!ll8 || ll8.length < blockSizeMax) {
        ll8 = new Uint8Array(blockSizeMax);
        tt = new Uint32Array(blockSizeMax);
      }
      for (;;) {
        const m1 = readBits(24);
        const m2 = readBits(24);
        if (m1 === 0x314159 && m2 === 0x265359) {
          readBits(16); readBits(16); // block CRC (not verified)
          decodeBlock(blockSizeMax);
        } else if (m1 === 0x177245 && m2 === 0x385090) {
          readBits(16); readBits(16); // stream CRC
          break;
        } else {
          throw new Error('bzip2: bad block magic');
        }
      }
      streams++;
    }
    if (!streams) throw new Error('bzip2: no stream found');
    return sink.result();
  }

  // ── Archive II framing ─────────────────────────────────────────────────────
  const CTM_BYTES = 12;
  const LEGACY_FRAME = 2432;

  function readAscii(u8, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) {
      const c = u8[off + i];
      if (c) s += String.fromCharCode(c);
    }
    return s;
  }

  function parseVolumeHeader(u8) {
    if (!u8 || u8.length < 24) return null;
    const tape = readAscii(u8, 0, 9);
    if (!/^AR2V\d{4}/.test(tape) && !/^ARCHIVE2/.test(tape)) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, 24);
    const mjd = dv.getUint32(12);
    const ms = dv.getUint32(16);
    return {
      version: tape.replace(/\.$/, ''),
      extension: readAscii(u8, 9, 3),
      time: mjd ? Date.UTC(1970, 0, 1) + (mjd - 1) * 86400000 + ms : null,
      icao: readAscii(u8, 20, 4)
    };
  }

  /** True when the bytes after the 24-byte volume header are LDM bzip2 records. */
  function isCompressedVolume(u8) {
    return u8.length >= 31 && u8[28] === 0x42 && u8[29] === 0x5a && u8[30] === 0x68;
  }

  // ── Radial collection ─────────────────────────────────────────────────────
  const DEFAULT_MOMENTS = ['REF', 'VEL', 'SW', 'ZDR', 'RHO'];

  function Level2Collector(options) {
    const opts = options || {};
    this.wanted = new Set(opts.moments || DEFAULT_MOMENTS);
    this.sweeps = new Map();
    this.site = null;
    this.vcp = null;
    this.maxElev = 0;
    this.firstRadialTime = null;
    this.lastRadialTime = null;
    this.messageCount = 0;
  }

  Level2Collector.prototype.addMessages = function (u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let off = 0;
    const n = u8.length;
    while (off + CTM_BYTES + 16 <= n) {
      const sizeHw = dv.getUint16(off + CTM_BYTES);
      const type = dv.getUint8(off + CTM_BYTES + 3);
      if (type === 31) {
        const msgBytes = sizeHw * 2;
        const end = off + CTM_BYTES + msgBytes;
        if (msgBytes < 16 || end > n) break;
        this.parseMessage31(dv, off + CTM_BYTES + 16, end);
        this.messageCount++;
        off = end;
      } else {
        off += LEGACY_FRAME;
      }
    }
  };

  Level2Collector.prototype.parseMessage31 = function (dv, base, end) {
    if (base + 32 > end) return;
    const ms = dv.getUint32(base + 4);
    const mjd = dv.getUint16(base + 8);
    const az = dv.getFloat32(base + 12);
    const azSpacing = dv.getUint8(base + 20);
    const elevNum = dv.getUint8(base + 22);
    const elevAngle = dv.getFloat32(base + 24);
    const nBlocks = Math.min(dv.getUint16(base + 30), 10);
    const time = Date.UTC(1970, 0, 1) + (mjd - 1) * 86400000 + ms;
    if (this.firstRadialTime === null || time < this.firstRadialTime) this.firstRadialTime = time;
    if (this.lastRadialTime === null || time > this.lastRadialTime) this.lastRadialTime = time;
    if (elevNum > this.maxElev) this.maxElev = elevNum;

    const radial = { az, moments: null };
    for (let b = 0; b < nBlocks; b++) {
      const ptr = dv.getUint32(base + 32 + b * 4);
      if (!ptr) continue;
      const p = base + ptr;
      if (p + 4 > end) continue;
      const btype = dv.getUint8(p);
      const name = String.fromCharCode(dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3)).trim();
      if (btype === 0x52 /* R */ && name === 'VOL') {
        if (!this.site && p + 44 <= end) {
          this.site = {
            lat: dv.getFloat32(p + 8),
            lon: dv.getFloat32(p + 12),
            heightM: dv.getInt16(p + 16) + dv.getUint16(p + 18)
          };
          this.vcp = dv.getUint16(p + 40);
        }
      } else if (btype === 0x44 /* D */ && this.wanted.has(name)) {
        if (p + 28 > end) continue;
        const ng = dv.getUint16(p + 8);
        const first = dv.getUint16(p + 10);
        const interval = dv.getUint16(p + 12);
        const wordSize = dv.getUint8(p + 19);
        const scale = dv.getFloat32(p + 20);
        const offset = dv.getFloat32(p + 24);
        const bytes = ng * (wordSize === 16 ? 2 : 1);
        if (!ng || !interval || p + 28 + bytes > end) continue;
        let data;
        if (wordSize === 16) {
          data = new Uint16Array(ng);
          for (let g = 0; g < ng; g++) data[g] = dv.getUint16(p + 28 + g * 2);
        } else {
          data = new Uint8Array(dv.buffer, dv.byteOffset + p + 28, ng).slice();
        }
        if (!radial.moments) radial.moments = {};
        radial.moments[name] = { ng, first, interval, wordSize, scale, offset, data };
      }
    }
    if (!radial.moments) return;

    let sweep = this.sweeps.get(elevNum);
    if (!sweep) {
      sweep = { elevNum, angleSum: 0, angleCount: 0, azSpacing, radials: [], moments: new Set(), time };
      this.sweeps.set(elevNum, sweep);
    }
    sweep.angleSum += elevAngle;
    sweep.angleCount++;
    sweep.radials.push(radial);
    for (const k in radial.moments) sweep.moments.add(k);
  };

  /** A sweep is complete once a later elevation has started. */
  Level2Collector.prototype.completedSweepFor = function (moment, allowIncomplete) {
    const nums = Array.from(this.sweeps.keys()).sort((a, b) => a - b);
    for (const num of nums) {
      const sw = this.sweeps.get(num);
      if (!sw.moments.has(moment)) continue;
      if (num < this.maxElev || allowIncomplete) return sw;
    }
    return null;
  };

  Level2Collector.prototype.isSatisfied = function (moments) {
    if (this.maxElev >= 5) return true;
    return moments.every(m => !!this.completedSweepFor(m, false));
  };

  /** Pack one moment of one sweep into contiguous arrays + an azimuth lookup table. */
  function packSweepMoment(sweep, moment) {
    const rads = sweep.radials.filter(r => r.moments && r.moments[moment]);
    if (!rads.length) return null;
    rads.sort((a, b) => a.az - b.az);
    const meta = rads[0].moments[moment];
    let ng = 0;
    for (const r of rads) ng = Math.max(ng, r.moments[moment].ng);
    const nRad = rads.length;
    const is16 = meta.wordSize === 16;
    const data = is16 ? new Uint16Array(nRad * ng) : new Uint8Array(nRad * ng);
    const az = new Float32Array(nRad);
    for (let i = 0; i < nRad; i++) {
      const m = rads[i].moments[moment];
      az[i] = rads[i].az;
      data.set(m.data.subarray(0, Math.min(m.ng, ng)), i * ng);
    }
    const spacing = sweep.azSpacing === 1 ? 0.5 : 1.0;
    const lut = buildAzimuthLut(az, spacing);
    return {
      moment,
      elevNum: sweep.elevNum,
      elevAngle: sweep.angleCount ? sweep.angleSum / sweep.angleCount : 0,
      nRad, ng,
      first: meta.first,
      interval: meta.interval,
      scale: meta.scale,
      offset: meta.offset,
      wordSize: meta.wordSize,
      az, azLut: lut,
      data,
      time: sweep.time
    };
  }

  /** 3600-entry (0.1°) table mapping azimuth → radial index, -1 where no radial covers it. */
  function buildAzimuthLut(az, spacing) {
    const lut = new Int32Array(3600).fill(-1);
    const n = az.length;
    if (!n) return lut;
    const maxGap = spacing * 0.75 + 0.05;
    let j = 0;
    for (let bin = 0; bin < 3600; bin++) {
      const a = (bin + 0.5) / 10;
      while (j < n - 1 && az[j + 1] <= a) j++;
      // Candidates: j, j+1, plus wrap-around neighbours.
      let best = -1, bestD = 999;
      const cands = [j, j + 1 < n ? j + 1 : 0, j - 1 >= 0 ? j - 1 : n - 1];
      for (const c of cands) {
        let d = Math.abs(az[c] - a);
        if (d > 180) d = 360 - d;
        if (d < bestD) { bestD = d; best = c; }
      }
      if (bestD <= maxGap) lut[bin] = best;
    }
    return lut;
  }

  /**
   * Incrementally parse an Archive II byte stream. Feed it chunks; it decompresses each
   * LDM record as soon as the full record is present.
   */
  function VolumeStreamParser(collector) {
    this.collector = collector;
    this.buf = new Uint8Array(1 << 20);
    this.len = 0;
    this.pos = 0;
    this.header = null;
    this.compressed = null;
    this.records = 0;
    this.bytesIn = 0;
  }
  VolumeStreamParser.prototype.push = function (chunk) {
    this.bytesIn += chunk.length;
    if (this.len + chunk.length > this.buf.length) {
      let cap = this.buf.length * 2;
      while (cap < this.len + chunk.length) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
    this._drain(false);
  };
  VolumeStreamParser.prototype.finish = function () {
    this._drain(true);
  };
  VolumeStreamParser.prototype._drain = function (final) {
    const u8 = this.buf;
    if (!this.header) {
      if (this.len < 31) return;
      this.header = parseVolumeHeader(u8.subarray(0, 24)) || { version: 'UNKNOWN' };
      this.compressed = isCompressedVolume(u8.subarray(0, this.len));
      this.pos = 24;
    }
    if (this.compressed) {
      const dv = new DataView(u8.buffer, u8.byteOffset, this.len);
      while (this.pos + 4 <= this.len) {
        const size = Math.abs(dv.getInt32(this.pos));
        if (!size) { this.pos += 4; continue; }
        if (this.pos + 4 + size > this.len) break;
        const rec = u8.subarray(this.pos + 4, this.pos + 4 + size);
        this.pos += 4 + size;
        this.records++;
        try {
          this.collector.addMessages(bunzip2(rec));
        } catch (err) {
          // A corrupt record should not kill the whole volume.
          if (typeof console !== 'undefined') console.warn('Level II record decode failed:', err && err.message);
        }
      }
    } else if (final) {
      this.collector.addMessages(u8.subarray(this.pos, this.len));
      this.pos = this.len;
    }
  };

  const api = {
    bunzip2,
    parseVolumeHeader,
    isCompressedVolume,
    Level2Collector,
    VolumeStreamParser,
    packSweepMoment,
    buildAzimuthLut
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NexradDecode = api;
})(typeof self !== 'undefined' ? self : this);
