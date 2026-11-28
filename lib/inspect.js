/**
 * Read an image's pixel dimensions from its header, without decoding pixels.
 *
 * The size matters twice: an 800×451 slide is below the resolution where a
 * small free model can see细小的遮挡, and a 2× upscale measurably helps. Knowing
 * the size lets the tool say so, and lets `audit` report real camera geometry
 * instead of guessing.
 *
 * Only the four formats the endpoint decodes are handled: PNG, JPEG, GIF, WebP.
 */

/**
 * @typedef {{width: number, height: number}} ImageSize
 */

/**
 * Read the size of one image buffer.
 * @param {Buffer} bytes image content, at least a few hundred bytes.
 * @returns {ImageSize|undefined} the size, or undefined when it cannot be read.
 */
export function imageSize(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) return undefined;
  if (bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return pngSize(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  if (bytes.toString('ascii', 0, 4) === 'GIF8') return gifSize(bytes);
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return webpSize(bytes);
  return undefined;
}

/**
 * PNG: IHDR is the first chunk, at a fixed offset.
 * @param {Buffer} bytes content.
 * @returns {ImageSize|undefined} size.
 */
function pngSize(bytes) {
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return undefined;
  return valid(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

/**
 * GIF: the logical screen descriptor follows the 6-byte signature.
 * @param {Buffer} bytes content.
 * @returns {ImageSize|undefined} size.
 */
function gifSize(bytes) {
  return valid(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
}

/**
 * WebP: three container layouts, each storing the size differently.
 * @param {Buffer} bytes content.
 * @returns {ImageSize|undefined} size.
 */
function webpSize(bytes) {
  const kind = bytes.toString('ascii', 12, 16);
  if (kind === 'VP8 ' && bytes.length > 30) {
    // Lossy: a 3-byte frame tag, then the 3-byte start code 9d 01 2a.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    return valid(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
  }
  if (kind === 'VP8L' && bytes.length > 25 && bytes[20] === 0x2f) {
    // Lossless: 14 bits of width-1, 14 bits of height-1, packed little-endian.
    const bits = bytes.readUInt32LE(21);
    return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
  }
  if (kind === 'VP8X' && bytes.length > 30) {
    // Extended: 24-bit canvas size minus one, stored little-endian.
    return valid(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
  }
  return undefined;
}

/**
 * JPEG: walk the marker segments until a start-of-frame carries the size.
 * @param {Buffer} bytes content.
 * @returns {ImageSize|undefined} size.
 */
function jpegSize(bytes) {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = bytes[at + 1];
    // Fill bytes and standalone markers carry no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return undefined;
    // SOF0–SOF15 except the four non-frame markers DHT/JPG/DAC/…
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      return valid(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5));
    }
    at += 2 + length;
  }
  return undefined;
}

/**
 * Reject nonsense before it reaches a report.
 * @param {number} width pixels.
 * @param {number} height pixels.
 * @returns {ImageSize|undefined} the size, or undefined when implausible.
 */
function valid(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return undefined;
  if (width <= 0 || height <= 0 || width > 100_000 || height > 100_000) return undefined;
  return { width, height };
}
