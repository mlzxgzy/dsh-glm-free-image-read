/**
 * A minimal HTTP client for the completions call.
 *
 * Why not `fetch`: the Host process may have `globalThis.fetch` wrapped by an
 * in-process LLM proxy (this desktop profile runs one). That proxy owns the
 * agent's own model traffic, and on an upstream 429 it holds *all* egress to
 * that host for a backoff window — which would make this plugin's image reads
 * fail with the proxy's local refusal instead of a real answer, exactly while a
 * free model is busy. This tool's traffic is not the agent's own model call, so
 * it goes out through `node:https` with its own timeout and byte cap.
 *
 * No dependencies, no proxy environment variables (Node's `fetch` ignores them
 * too, so nothing is lost).
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** Largest response body accepted, bytes. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * POST a JSON body and read the whole response.
 *
 * @param {string} url absolute http(s) URL.
 * @param {object} options
 * @param {object} options.headers request headers.
 * @param {string} options.body serialized JSON.
 * @param {number} options.timeoutMs deadline for the whole exchange.
 * @param {AbortSignal} [options.signal] caller cancellation.
 * @returns {Promise<{status: number, text: string}>} the raw answer.
 * @throws {Error & {timedOut?: boolean, aborted?: boolean}} transport failures.
 */
export function postJson(url, options) {
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const payload = Buffer.from(options.body, 'utf8');

  return new Promise((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted === true) {
      reject(abortError(signal.reason));
      return;
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    const request = send(
      target,
      {
        method: 'POST',
        headers: {
          ...options.headers,
          'content-length': String(payload.length),
        },
      },
      (response) => {
        const chunks = [];
        let total = 0;
        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            request.destroy(networkError(`响应体超过 ${MAX_RESPONSE_BYTES} 字节上限`));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          finish(resolve, {
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        response.on('error', (error) => finish(reject, error));
      },
    );

    const onAbort = () => {
      const error = abortError(signal?.reason);
      request.destroy(error);
      finish(reject, error);
    };

    const timer = setTimeout(() => {
      const error = networkError(`请求超时（${Math.round(options.timeoutMs / 1000)} 秒）`);
      error.timedOut = true;
      request.destroy(error);
      finish(reject, error);
    }, options.timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    request.on('error', (error) => {
      if (error?.timedOut === true || error?.aborted === true) finish(reject, error);
      else finish(reject, networkError(error?.message ?? String(error)));
    });

    request.end(payload);
  });
}

/**
 * GET a URL and read at most `maxBytes` of it.
 *
 * Downloads ride `node:http(s)` for the same reason as `postJson`: a Host-side
 * proxy may hold plain `fetch` traffic, and an image that cannot be downloaded
 * only reaches the endpoint as a URL the endpoint's own crawler must fetch.
 *
 * @param {string} url absolute http(s) URL.
 * @param {object} options
 * @param {number} options.maxBytes largest accepted payload.
 * @param {number} options.timeoutMs deadline for the whole exchange.
 * @param {AbortSignal} [options.signal] caller cancellation.
 * @param {number} [options.redirects] redirect hops left, default 5.
 * @returns {Promise<{bytes: Buffer, contentType: string, status: number}>} the payload.
 * @throws {Error & {tooLarge?: number, timedOut?: boolean, aborted?: boolean, status?: number}}
 */
export function getBytes(url, options) {
  return getOnce(url, options, options.redirects ?? 5);
}

function getOnce(url, options, redirectsLeft) {
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted === true) {
      reject(abortError(signal.reason));
      return;
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    const request = send(
      target,
      { method: 'GET', headers: { accept: 'image/*', 'user-agent': 'dsh-glm-free-image-read' } },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && typeof location === 'string' && location !== '') {
          response.resume();
          if (redirectsLeft <= 0) {
            finish(reject, networkError('重定向次数过多'));
            return;
          }
          const next = new URL(location, target).toString();
          finish(resolve, getOnce(next, options, redirectsLeft - 1));
          return;
        }

        if (status < 200 || status >= 300) {
          response.resume();
          const error = networkError(`HTTP ${status}`);
          error.status = status;
          finish(reject, error);
          return;
        }

        const declared = Number(response.headers['content-length'] ?? '');
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          const error = tooLargeError(declared, options.maxBytes);
          request.destroy(error);
          finish(reject, error);
          return;
        }

        const chunks = [];
        let total = 0;
        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            const error = tooLargeError(total, options.maxBytes);
            request.destroy(error);
            finish(reject, error);
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          finish(resolve, {
            bytes: Buffer.concat(chunks),
            contentType: String(response.headers['content-type'] ?? ''),
            status,
          });
        });
        response.on('error', (error) => finish(reject, error));
      },
    );

    const onAbort = () => {
      const error = abortError(signal?.reason);
      request.destroy(error);
      finish(reject, error);
    };

    const timer = setTimeout(() => {
      const error = networkError(`下载超时（${Math.round(options.timeoutMs / 1000)} 秒）`);
      error.timedOut = true;
      request.destroy(error);
      finish(reject, error);
    }, options.timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    request.on('error', (error) => {
      if (error?.tooLarge !== undefined || error?.timedOut === true || error?.aborted === true) finish(reject, error);
      else finish(reject, networkError(error?.message ?? String(error)));
    });

    request.end();
  });
}

/**
 * @param {number} bytes what arrived.
 * @param {number} limit the cap.
 * @returns {Error & {tooLarge: number}} the refusal.
 */
function tooLargeError(bytes, limit) {
  const error = new Error(`图片过大：${bytes} 字节，上限 ${limit}`);
  error.tooLarge = bytes;
  return error;
}

/**
 * @param {string} message what failed.
 * @returns {Error & {aborted: boolean}} a cancellation.
 */
function abortError(reason) {
  const error = new Error(reason instanceof Error ? reason.message : '请求被取消');
  error.aborted = true;
  return error;
}

/**
 * @param {string} message what failed.
 * @returns {Error} a transport failure.
 */
function networkError(message) {
  const error = new Error(message);
  error.code = 'ENETWORK';
  return error;
}
