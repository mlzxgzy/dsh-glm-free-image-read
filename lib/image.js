/**
 * Turn a user/model-supplied image reference into something the GLM endpoint
 * accepts: raw base64 of the original bytes, or the URL itself.
 *
 * Sending bytes is the default even for an http(s) URL: the endpoint's own
 * crawler is blocked by some CDNs (wikimedia rejects it), while a download from
 * this machine succeeds. The URL is passed through only when the download
 * fails, so a hotlink-protected image still has one chance.
 */
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUrl } from './guard.js';
import { getBytes } from './http.js';
import { imageSize } from './inspect.js';
import { resolveImagePath } from './paths.js';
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
 * Formats that hold pages of pictures but are not pictures themselves.
 * Naming them turns "无法识别的格式" into an instruction the caller can follow.
 */
const DOCUMENT_EXTENSIONS = {
  '.pptx': 'PowerPoint',
  '.ppt': 'PowerPoint',
  '.pdf': 'PDF',
  '.docx': 'Word',
  '.doc': 'Word',
  '.xlsx': 'Excel',
  '.key': 'Keynote',
  '.odp': 'OpenDocument 演示',
};

/**
 * Classify an image reference without touching the network.
 * @param {string} raw the model-supplied value.
 * @returns {'data'|'url'|'attachment'|'file'|'unsupported'} what it is.
 */
export function sourceKind(raw) {
  const value = String(raw).trim();
  if (ATTACHMENT_ID.test(value)) return 'attachment';
  if (/^data:image\//i.test(value)) return 'data';
  if (/^https?:\/\//i.test(value)) return 'url';
  // Any other scheme is a URL this tool does not read; calling it a file would
  // produce a confusing NOT_FOUND for `ftp://…`.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value) && !/^file:\/\//i.test(value)) {
    return 'unsupported';
  }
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
 * @param {string} [options.cwd] directory a relative path starts at.
 * @param {boolean} [options.allowPrivateUrls] permit loopback downloads.
 * @returns {Promise<{url: string, bytes?: number, width?: number, height?: number, mediaType?: string,
 *   source: 'data'|'url'|'file'|'attachment', path?: string, note?: string}>}
 *   `url` is what goes on the wire; `path` is the resolved local file when there is one.
 */
export async function loadImage(raw, options) {
  const kind = sourceKind(raw);
  if (kind === 'unsupported') {
    throw imageError('BAD_URL', `不支持的地址形式：${String(raw).slice(0, 120)}。请用文件路径、http(s) URL、data: URL 或 sha256: 附件 id。`);
  }
  if (kind === 'attachment') {
    const bytes = await readAttachment(String(raw).trim());
    if (bytes.length > options.maxBytes) throw tooLarge(bytes.length, options.maxBytes);
    const mediaType = sniffMediaType(bytes);
    if (mediaType === undefined) throw imageError('UNSUPPORTED_FORMAT', '附件不是可识别的图片格式（支持 PNG / JPEG / WebP / GIF）');
    return { ...b64(bytes, mediaType, 'attachment'), ...sizeOf(bytes) };
  }
  if (kind === 'data') {
    const url = String(raw).trim();
    const comma = url.indexOf(',');
    const head = comma === -1 ? '' : url.slice(0, comma);
    const payload = comma === -1 ? '' : url.slice(comma + 1);
    if (comma === -1 || payload === '') throw imageError('BAD_IMAGE', 'data: URL 没有内容');
    const declared = Math.floor((payload.length * 3) / 4);
    if (declared > options.maxBytes) throw tooLarge(declared, options.maxBytes);
    const mediaType = /^data:([^;,]+)/i.exec(head)?.[1];
    let buffer;
    try {
      buffer = Buffer.from(payload, 'base64');
    } catch {
      throw imageError('BAD_IMAGE', 'data: URL 的 base64 内容无法解码');
    }
    if (buffer.length === 0) throw imageError('BAD_IMAGE', 'data: URL 没有内容');
    // Re-sent as bare base64 for the same reason as a local file: the endpoint
    // rejects the `data:` spelling on the 4.6V models with error 1214.
    return { url: buffer.toString('base64'), bytes: buffer.length, mediaType, source: 'data', ...sizeOf(buffer) };
  }

  if (kind === 'url') {
    const verdict = await checkUrl(raw, { allowPrivate: options.allowPrivateUrls === true });
    if (verdict.ok === false) throw imageError(verdict.code, verdict.message);
    const url = verdict.url;
    try {
      const downloaded = await download(url, options);
      return {
        ...b64(downloaded.bytes, downloaded.mediaType, 'url'),
        ...sizeOf(downloaded.bytes),
        origin: url,
      };
    } catch (error) {
      if (error?.code === 'SSRF_BLOCKED' || error?.code === 'BAD_URL') throw error;
      if (error?.code === 'TOO_LARGE') throw error;
      if (error?.aborted === true) throw imageError('CANCELLED', '下载被取消');
      // The endpoint gets one attempt with the URL itself before the failure
      // surfaces: a server-side fetch is the only way past a crawler refusal.
      return {
        url,
        source: 'url',
        origin: url,
        note: `下载失败，改用直链交给服务端拉取：${error?.message ?? error}`,
      };
    }
  }

  const value = String(raw).trim();
  const absolute = /^file:\/\//i.test(value) ? fileURLToPath(value) : value;
  const resolved = resolveImagePath(absolute, options.cwd);
  const ext = extname(resolved.path).toLowerCase();
  if (DOCUMENT_EXTENSIONS[ext] !== undefined) {
    throw imageError(
      'NEEDS_CONVERSION',
      `${resolved.path} 是 ${DOCUMENT_EXTENSIONS[ext]} 文档，不是图片。请先导出为单页图片，例如：\n` +
        `  soffice --headless --convert-to pdf "${resolved.path}" && pdftoppm -png -r 150 -f 7 -l 7 out.pdf page\n` +
        `或者告诉我要读哪一页，用 shell 工具转换后再传生成的 PNG。`,
    );
  }
  let bytes;
  try {
    bytes = await readFile(resolved.path);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      const where = resolved.tried.map((candidate) => `  ${candidate}`).join('\n');
      throw imageError(
        'NOT_FOUND',
        `找不到图片文件：${value}\n已尝试的绝对路径：\n${where}\n` +
          `（相对路径按会话工作目录解析；用 working_directory 查看当前目录。）`,
      );
    }
    if (error && error.code === 'EISDIR') throw imageError('NOT_IMAGE', `这是一个目录，不是图片：${resolved.path}`);
    if (error && error.code === 'EACCES') throw imageError('PERMISSION', `没有读取权限：${resolved.path}`);
    throw imageError('READ_FAILED', `读取图片失败（${resolved.path}）：${error?.message ?? error}`);
  }
  if (bytes.length > options.maxBytes) throw tooLarge(bytes.length, options.maxBytes);
  const mediaType = sniffMediaType(bytes);
  if (mediaType === undefined) {
    throw imageError(
      'UNSUPPORTED_FORMAT',
      `无法识别的图片格式（支持 PNG / JPEG / WebP / GIF）：${resolved.path}。` +
        `如果这是 HEIC / AVIF / SVG，请先转换成 PNG。`,
    );
  }
  return { ...b64(bytes, mediaType, 'file'), ...sizeOf(bytes), path: resolved.path };
}

/**
 * Build the wire form of local bytes.
 * @param {Buffer} bytes content.
 * @param {string} mediaType detected type.
 * @param {'data'|'url'|'file'|'attachment'} source how the bytes arrived.
 * @returns {{url: string, bytes: number, mediaType: string, source: string}} wire description.
 */
function b64(bytes, mediaType, source) {
  return { url: base64Payload(bytes, mediaType), bytes: bytes.length, mediaType, source };
}

/**
 * The exact `data:` form the endpoint accepts for a vision part is the bare
 * base64 string; the `data:` prefix is rejected with 1214. Callers that need a
 * real data URL (a UI preview) use this helper instead.
 * @param {Buffer} bytes content.
 * @param {string} mediaType detected type.
 * @returns {string} bare base64.
 */
function base64Payload(bytes, mediaType) {
  void mediaType;
  return bytes.toString('base64');
}

/**
 * Pixel size, when the header can be read.
 * @param {Buffer} bytes content.
 * @returns {{width?: number, height?: number}} spreadable members.
 */
function sizeOf(bytes) {
  const size = imageSize(bytes);
  if (size === undefined) return {};
  return { width: size.width, height: size.height };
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
  let answer;
  try {
    answer = await getBytes(url, {
      maxBytes: options.maxBytes,
      timeoutMs: Math.min(options.timeoutMs, 30000),
      signal: options.signal,
    });
  } catch (error) {
    if (error?.tooLarge !== undefined) throw tooLarge(error.tooLarge, options.maxBytes);
    if (error?.aborted === true) throw imageError('CANCELLED', '下载被取消');
    throw error;
  }
  const mediaType = sniffMediaType(answer.bytes) ?? normalizeType(answer.contentType);
  if (mediaType === undefined) {
    throw imageError(
      'UNSUPPORTED_FORMAT',
      `响应不是图片（content-type: ${answer.contentType || '无'}）。`,
    );
  }
  return { bytes: answer.bytes, mediaType };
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
