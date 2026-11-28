/**
 * A URL policy for image downloads.
 *
 * The model hands this tool arbitrary strings, so a URL here is untrusted
 * input: `http://127.0.0.1:9200/` or `http://169.254.169.254/latest/meta-data/`
 * must not be turned into a request from this machine. Cloud metadata and
 * loopback are refused by name and by address; every hostname is also resolved
 * and refused when a resolved address is private, loopback, or link-local. The
 * endpoint's own crawler already refuses these, so nothing is lost.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Hostnames that name this machine or a metadata service. */
const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'ip6-localhost',
  'ip6-loopback',
]);

/** Suffixes that never name a public host. */
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * Decide whether a URL may be fetched.
 *
 * @param {string} raw URL from the model.
 * @param {object} [options]
 * @param {boolean} [options.allowPrivate] permit loopback and private ranges.
 * @returns {Promise<{ok: true, url: string} | {ok: false, code: string, message: string}>} verdict.
 */
export async function checkUrl(raw, options = {}) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return refuse('BAD_URL', `不是合法的 URL：${String(raw).slice(0, 120)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return refuse('BAD_URL', `只接受 http(s) 地址，收到的是 ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    return refuse('BAD_URL', 'URL 里不要带用户名或密码');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (options.allowPrivate === true) return { ok: true, url: url.toString() };

  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return refuse('SSRF_BLOCKED', `拒绝访问本机或内网地址：${host}。要读本机图片请直接给文件路径。`);
  }

  const literal = isIP(host);
  if (literal !== 0) {
    const verdict = classify(host, literal);
    if (verdict !== undefined) return refuse('SSRF_BLOCKED', reason(host, verdict));
    return { ok: true, url: url.toString() };
  }

  let addresses;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    return refuse('BAD_URL', `无法解析主机名 ${host}：${error?.message ?? error}`);
  }
  if (addresses.length === 0) return refuse('BAD_URL', `主机名 ${host} 没有解析结果`);
  for (const entry of addresses) {
    const verdict = classify(entry.address, isIP(entry.address));
    if (verdict !== undefined) return refuse('SSRF_BLOCKED', reason(host, verdict));
  }
  return { ok: true, url: url.toString() };
}

/**
 * Is this address outside the public internet?
 * @param {string} address IPv4 or IPv6.
 * @param {number} family 4 or 6.
 * @returns {string|undefined} a short category, or undefined when public.
 */
export function classify(address, family) {
  if (family === 4) return classifyV4(address);
  if (family === 6) return classifyV6(address);
  return undefined;
}

function classifyV4(address) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return 'invalid';
  }
  const [a, b] = parts;
  if (a === 0) return 'this-network';
  if (a === 10) return 'private';
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'carrier-grade-nat';
  if (a === 192 && b === 0) return 'reserved';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmark';
  if (a >= 224) return 'multicast-or-reserved';
  return undefined;
}

function classifyV6(address) {
  const value = address.toLowerCase();
  if (value === '::' || value === '::1') return 'loopback';
  if (/^f[cd]/.test(value)) return 'private';
  if (/^fe[89ab]/.test(value)) return 'link-local';
  if (value.startsWith('::ffff:')) {
    const tail = value.slice('::ffff:'.length);
    const family = isIP(tail);
    if (family === 4) return classifyV4(tail);
    // `::ffff:7f00:1` style: expand the last two groups.
    const groups = tail.split(':');
    if (groups.length === 2) {
      const high = parseInt(groups[0], 16);
      const low = parseInt(groups[1], 16);
      if (Number.isInteger(high) && Number.isInteger(low)) {
        const mapped = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
        return classifyV4(mapped);
      }
    }
    return 'mapped';
  }
  if (value.startsWith('ff')) return 'multicast';
  return undefined;
}

function reason(host, category) {
  const what =
    category === 'loopback'
      ? '本机回环地址'
      : category === 'private'
        ? '内网地址'
        : category === 'link-local'
          ? '链路本地地址（含云元数据服务）'
          : category === 'multicast' || category === 'multicast-or-reserved'
            ? '组播/保留地址'
            : '非公网地址';
  return `拒绝访问 ${host}：解析到${what}。要读本机图片请直接给文件路径。`;
}

function refuse(code, message) {
  return { ok: false, code, message };
}
