/*
 * Minimal ZIP reader for MobileInspect exports. Reads the central directory (Android's ZipOutputStream writes sizes
 * after the data, so local headers can say 0), supports stored (iOS) and deflated (Android) entries, and inflates
 * with the platform's DecompressionStream. No network, no dependencies. Works as a classic browser script (file://)
 * and in Node 18+.
 */
(function (root) {
  'use strict';

  /** Refuse archives that would expand beyond this (a bug report is a few MB). */
  const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot unzip compressed files (no DecompressionStream). Use a current Chrome, Edge, Firefox or Safari.');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /**
   * @param {ArrayBuffer|Uint8Array} input
   * @returns {Promise<Map<string, Uint8Array>>} entry name -> bytes (directories skipped)
   */
  async function readZip(input) {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const utf8 = new TextDecoder('utf-8');

    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 0xffff); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);

    const out = new Map();
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip (central directory).');
      const method = dv.getUint16(p + 10, true);
      const compressedSize = dv.getUint32(p + 20, true);
      const size = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOffset = dv.getUint32(p + 42, true);
      const name = utf8.decode(u8.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;

      if (localOffset + 30 > u8.length || dv.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`Damaged zip (${name}).`);
      const start = localOffset + 30 + dv.getUint16(localOffset + 26, true) + dv.getUint16(localOffset + 28, true);
      if (start + compressedSize > u8.length) throw new Error(`Damaged zip (${name} is cut off).`);
      total += size;
      if (total > MAX_TOTAL_BYTES) throw new Error('Zip is too large to open here.');
      const data = u8.subarray(start, start + compressedSize);

      let bytes;
      if (method === 0) bytes = data;
      else if (method === 8) bytes = await inflateRaw(data);
      else throw new Error(`Unsupported compression in ${name} (method ${method}).`);
      if (bytes.length !== size) throw new Error(`Damaged zip (${name} has the wrong size).`);
      out.set(name, bytes);
    }
    return out;
  }

  const api = { readZip, inflateRaw, MAX_TOTAL_BYTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MIZip = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
