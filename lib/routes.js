/**
 * The settings page's HTTP surface.
 *
 * The browser never reads the API key back: `GET /glm-free-image-read/config` returns
 * the settings plus a masked presence marker, and the key travels one way only.
 * Everything is fenced to same-origin loopback requests, so a page on another
 * site cannot spend the key or rewrite the endpoint.
 */
import * as cache from './cache.js';
import { keyStatus, clearKey, saveKey } from './credentials.js';
import { PROBE_IDS } from './probes.js';
import { MODES, readImage } from './read.js';
import { completionsUrl, readConfig, trimUrl, writeConfig, DEFAULTS, FREE_MODELS } from './store.js';

/** Longest body accepted on the settings route, bytes. */
const MAX_BODY = 64 * 1024;

/** Fields the page may write; anything else in the body is ignored. */
const WRITABLE = [
  'baseUrl',
  'model',
  'fallbackModel',
  'thinking',
  'timeoutMs',
  'maxImageBytes',
  'toolName',
  'systemPrompt',
  'retries',
  'cache',
  'allowPrivateUrls',
];

/** Refusal text for a request that is not this machine's own page. */
export const REFUSAL = 'request refused: this route answers same-origin loopback only';

/**
 * Register the routes on the web server.
 * @param {object} ctx plugin context (carries `webServer` through inject).
 * @param {{onChange?: () => void}} [hooks] notified after a settings save.
 * @returns {() => void} disposer.
 */
export function registerRoutes(ctx, hooks = {}) {
  const off = [
    ctx.webServer.register({
      kind: 'exact',
      path: '/glm-free-image-read/config',
      handler: (req, res) => configRoute(ctx, req, res, hooks),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: '/glm-free-image-read/test',
      handler: (req, res) => testRoute(ctx, req, res),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: '/glm-free-image-read/status',
      handler: (req, res) => statusRoute(ctx, req, res),
    }),
  ];
  return () => {
    for (const dispose of off) {
      try {
        dispose?.();
      } catch {
        // Already gone.
      }
    }
  };
}

/**
 * GET returns the current view; POST saves a partial patch.
 * @param {object} ctx plugin context.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 * @param {{onChange?: () => void}} hooks notified after a save.
 */
async function configRoute(ctx, req, res, hooks = {}) {
  if (!isTrustedRequest(req)) return send(res, 403, { error: REFUSAL });
  if (req.method === 'GET') {
    try {
      return send(res, 200, await view(ctx));
    } catch (error) {
      return send(res, 500, { error: String(error?.message ?? error) });
    }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    return send(res, 400, { error: String(error?.message ?? error) });
  }

  const patch = {};
  for (const field of WRITABLE) {
    if (Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field];
  }
  if (typeof patch.baseUrl === 'string') patch.baseUrl = trimUrl(patch.baseUrl);
  if (typeof patch.model === 'string' && !isFreeModel(patch.model)) {
    return send(res, 400, { error: `只能选择免费模型：${FREE_MODELS.map((m) => m.id).join(' / ')}` });
  }
  if (typeof patch.fallbackModel === 'string' && patch.fallbackModel !== '' && !isFreeModel(patch.fallbackModel)) {
    return send(res, 400, { error: `备用模型也必须是免费模型：${FREE_MODELS.map((m) => m.id).join(' / ')}` });
  }

  try {
    if (Object.keys(patch).length > 0) {
      await writeConfig(patch);
      // A changed endpoint, model or instruction makes old answers stale.
      cache.clear();
    }
    if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') {
      await saveKey(ctx, body.apiKey.trim());
    }
    if (body.apiKey === '') await clearKey(ctx);
    hooks.onChange?.();
    return send(res, 200, await view(ctx));
  } catch (error) {
    return send(res, 500, { error: String(error?.message ?? error) });
  }
}

/**
 * A one-shot read used by the page's "试一下" button.
 * @param {object} ctx plugin context.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 */
async function testRoute(ctx, req, res) {
  if (!isTrustedRequest(req)) return send(res, 403, { error: REFUSAL });
  if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    return send(res, 400, { error: String(error?.message ?? error) });
  }
  const path = typeof body.path === 'string' ? body.path.trim() : '';
  if (path === '') return send(res, 400, { error: '请填写图片路径或 URL' });
  const mode = typeof body.mode === 'string' && MODES.includes(body.mode) ? body.mode : 'describe';
  const controller = new AbortController();
  res.on('close', () => controller.abort(new Error('客户端已断开')));
  try {
    const value = await readImage(ctx, {
      path,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      model: typeof body.model === 'string' && body.model !== '' ? body.model : undefined,
      mode,
      // A short probe list keeps the page's button responsive: the full audit
      // is four requests, which is a tool's job, not a button's.
      ...(mode === 'audit' && Array.isArray(body.probes) ? { probes: body.probes } : {}),
      counterCheck: body.counterCheck === true,
      votes: typeof body.votes === 'number' ? body.votes : undefined,
      cache: body.cache !== false,
      signal: controller.signal,
    });
    return send(res, 200, { ok: true, ...value });
  } catch (error) {
    return send(res, 200, {
      ok: false,
      code: error?.code ?? 'ERROR',
      message: error?.message ?? String(error),
      ...(Array.isArray(error?.attempts) ? { attempts: error.attempts } : {}),
    });
  }
}

/**
 * A cheap readiness check: key present, endpoint reachable shape, cache size.
 * It does not spend a model request.
 * @param {object} ctx plugin context.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 */
async function statusRoute(ctx, req, res) {
  if (!isTrustedRequest(req)) return send(res, 403, { error: REFUSAL });
  if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
  try {
    const { settings } = await readConfig();
    const key = await keyStatus(ctx);
    return send(res, 200, {
      ok: true,
      ready: key.configured === true,
      key,
      models: FREE_MODELS,
      probes: PROBE_IDS,
      modes: MODES,
      cacheEntries: cache.size(),
      endpoint: completionsUrl(settings.baseUrl),
      settings: (({ apiKey: _hidden, ...visible }) => visible)(settings),
    });
  } catch (error) {
    return send(res, 500, { ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * Everything the page needs, with the key reduced to a presence marker.
 * @param {object} ctx plugin context.
 * @returns {Promise<object>} the view.
 */
async function view(ctx) {
  const { settings, exists, error } = await readConfig();
  const key = await keyStatus(ctx);
  const { apiKey, ...rest } = settings;
  return {
    settings: rest,
    key,
    models: FREE_MODELS,
    probes: PROBE_IDS,
    modes: MODES,
    defaults: (({ apiKey: _hidden, ...visible }) => visible)(DEFAULTS),
    stored: exists,
    configError: error,
    configPath: configLocation(),
    cacheEntries: cache.size(),
  };
}

/**
 * Where the settings file lives, for display only.
 * @returns {string} path.
 */
function configLocation() {
  // Imported lazily to keep this module free of a top-level fs dependency.
  const home = process.env.DSH_HOME ?? `${process.env.HOME ?? ''}/.dsh`;
  return `${home}/glm-free-image-read/config.json`;
}

/**
 * @param {string} model model id.
 * @returns {boolean} whether it is one of the offered free models.
 */
function isFreeModel(model) {
  return FREE_MODELS.some((entry) => entry.id === model);
}

/**
 * Read and parse a bounded JSON body.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {Promise<object>} the parsed object.
 */
async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error('request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object');
  return parsed;
}

/**
 * Answer with JSON.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {object} body payload.
 */
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Same fence the shipped plugins use: loopback Host, same-origin, not cross-site.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean} whether the request may proceed.
 */
export function isTrustedRequest(req) {
  const host = req.headers?.host;
  if (typeof host !== 'string' || host === '') return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (!isLoopbackHost(hostUrl.hostname)) return false;
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers?.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

/**
 * @param {string} hostname host part of a URL.
 * @returns {boolean} true for 127/8, ::1 and their mapped forms.
 */
function isLoopbackHost(hostname) {
  const name = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (name === 'localhost' || name === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)) return true;
  return name === '::ffff:127.0.0.1';
}
