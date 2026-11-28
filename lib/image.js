/**
 * Turn a user/model-supplied image reference into something the GLM endpoint
 * accepts: a `data:` URL of the original bytes, or the URL itself.
 *
 * Sending bytes is the default even for an http(s) URL: the endpoint's own
 * crawler is blocked by some CDNs (wikimedia rejects it), while a download from
 * this machine succeeds. The URL is passed through only when the download
 * fails, so a hotlink-protected image still has one chance.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dshHome } from './store.js';

/** Magic-byte sniffing for the four formats the endpoint decodes. */
const SIGNATURES = [
  { mediaType: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mediaType: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mediaType: 'image/gif', test: (b) => b.length > 6 && b.toString('ascii', 0, 4) === 'GIF8' },
  {
    mediaType: 'image/webp',
    test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  },
];

/** A durable attachment id, as it appears in pasted-image evidence. */
const ATTACHMENT_ID = /^sha256:[a-f0-9]{64}$/i;

/**
 * Classify an image reference without touching the network.
 * @param {string} raw the model-supplied value.
 * @returns {'data'|'url'|'attachment'|'file'} what it is.
 */
export function sourceKind(raw) {
  const value = String(raw).trim();
  if (ATTACHMENT_ID.test(value)) return 'attachment';
  if (/^data:image\//i.test(value)) return 'data';
  if (/^https?:\/\//i.test(value)) return 'url';
  return 'file';
}

/**
 * Detect the media type from the first bytes.
 * @param {Buffer} bytes file content.
 * @returns {string|undefined} `image/png` and friends, or undefined.
 */
export function sniffMediaType(bytes) {
  for (const signature of SIGNATURES) {
    if (signature.test(bytes)) return signature.mediaType;
  }
  return undefined;
}

/**
 * Load one image reference.
 *
 * @param {string} raw URL, `file:`/absolute path, or `data:` URL.
 * @param {object} options limits.
 * @param {number} options.maxBytes largest accepted payload.
 * @param {number} options.timeoutMs download deadline.
 * @param {AbortSignal} [options.signal] caller cancellation.
 * @returns {Promise<{url: string, bytes?: number, mediaType?: string, source: 'data'|'url'|'file', note?: string}>}
 *   `url` is what goes on the wire.
 */
export async function loadImage(raw, options) {
  const kind = sourceKind(raw);
  if (kind === 'attachment') {
    const bytes = await readAttachment(String(raw).trim());
    if (bytes.length > options.maxBytes) throw tooLarge(bytes.length, options.maxBytes);
    const mediaType = sniffMediaType(bytes);
    if (mediaType === undefined) throw imageError('BAD_IMAGE', '附件不是可识别的图片格式');
    return {
      url: `data:${mediaType};base64,${bytes.toString('base64')}`,
      bytes: bytes.length,
      mediaType,
      source: 'attachment',
    };
  }
  if (kind === 'data') {
    const url = String(raw).trim();
    const comma = url.indexOf(',');
    const head = comma === -1 ? '' : url.slice(0, comma);
    const payload = comma === -1 ? '' : url.slice(comma + 1);
    if (comma === -1 || payload === '') throw imageError('BAD_IMAGE', 'data: URL 没有内容');
    const bytes = Math.floor((payload.length * 3) / 4);
    if (bytes > options.maxBytes) throw tooLarge(bytes, options.maxBytes);
    const mediaType = /^data:([^;,]+)/i.exec(head)?.[1];
    return { url, bytes, mediaType, source: 'data' };
  }

  if (kind === 'url') {
    const url = String(raw).trim();
    try {
      const downloaded = await download(url, options);
      return {
        url: `data:${downloaded.mediaType};base64,${downloaded.bytes.toString('base64')}`,
        bytes: downloaded.bytes.length,
        mediaType: downloaded.mediaType,
        source: 'url',
      };
    } catch (error) {
      // The endpoint gets one attempt with the URL itself before the failure
      // surfaces: a server-side fetch is the only way past a crawler refusal.
      return {
        url,
        source: 'url',
        note: `下载失败，改用直链交给服务端拉取：${error.message}`,
      };
    }
  }

  const path = String(raw).trim().replace(/^file:\/\//i, '');
  const file = /^file:\/\//i.test(String(raw).trim()) ? fileURLToPath(String(raw).trim()) : path;
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw imageError('NOT_FOUND', `找不到图片文件：${file}`);
    if (error && error.code === 'EISDIR') throw imageError('BAD_IMAGE', `这是一个目录，不是图片：${file}`);
    throw imageError('READ_FAILED', `读取图片失败：${error?.message ?? error}`);
  }
  if (bytes.length > options.maxBytes) throw tooLarge(bytes.length, options.maxBytes);
  const mediaType = sniffMediaType(bytes);
  if (mediaType === undefined) {
    throw imageError(
      'BAD_IMAGE',
      `无法识别的图片格式（支持 PNG / JPEG / WebP / GIF）：${file}。如果这是 HEIC 或 AVIF，请先转换成 PNG。`,
    );
  }
  return {
    url: `data:${mediaType};base64,${bytes.toString('base64')}`,
    bytes: bytes.length,
    mediaType,
    source: 'file',
  };
}

/**
 * Read a durable attachment object.
 *
 * Attachments are content-addressed under `$DSH_HOME/attachments/v1/objects`,
 * two hex characters deep. Reading the file directly keeps this plugin free of
 * a Host `attachments` service dependency, and the id already names the bytes.
 *
 * @param {string} id `sha256:<64 hex>`.
 * @returns {Promise<Buffer>} the stored bytes.
 */
async function readAttachment(id) {
  const hash = id.slice('sha256:'.length).toLowerCase();
  const file = join(dshHome(), 'attachments', 'v1', 'objects', hash.slice(0, 2), hash);
  try {
    return await readFile(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw imageError(
        'NOT_FOUND',
        `找不到附件 ${id}。它可能已被清理，或不属于当前 Harness 的附件库；请重新粘贴图片，或直接给出文件路径。`,
      );
    }
    throw imageError('READ_FAILED', `读取附件失败：${error?.message ?? error}`);
  }
}

/**
 * Download an image with a hard byte cap.
 * @param {string} url http(s) address.
 * @param {{maxBytes: number, timeoutMs: number, signal?: AbortSignal}} options limits.
 * @returns {Promise<{bytes: Buffer, mediaType: string}>} the payload.
 */
async function download(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('下载超时')), Math.min(options.timeoutMs, 30000));
  const relay = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', relay, { once: true });
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept: 'image/*' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      throw tooLarge(declared, options.maxBytes);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body ?? []) {
      total += chunk.length;
      if (total > options.maxBytes) throw tooLarge(total, options.maxBytes);
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    const mediaType = sniffMediaType(bytes) ?? normalizeType(response.headers.get('content-type'));
    if (mediaType === undefined) throw new Error(`响应不是图片（content-type: ${response.headers.get('content-type') ?? '无'}）`);
    return { bytes, mediaType };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', relay);
  }
}

function normalizeType(header) {
  const value = String(header ?? '').split(';')[0].trim().toLowerCase();
  if (value === 'image/jpg') return 'image/jpeg';
  return /^image\/(png|jpeg|webp|gif)$/.test(value) ? value : undefined;
}

function tooLarge(bytes, limit) {
  return imageError('TOO_LARGE', `图片过大：${formatBytes(bytes)}，上限 ${formatBytes(limit)}`);
}

/**
 * A failure the tool reports as a plain, actionable message.
 * @param {string} code stable code.
 * @param {string} message user-facing text.
 * @returns {Error & {code: string}} the error.
 */
export function imageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Human byte size.
 * @param {number} bytes count.
 * @returns {string} e.g. `1.4 MB`.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
