/**
 * Plugin-owned settings: a small JSON document under the harness home.
 *
 * This is not the profile patch. The profile's `cordis.patch.yml` belongs to
 * the user and carries other plugins' rows; this file is ours alone, written
 * only through the settings page, and it never leaves the machine (mode 0600).
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Default free endpoint. Both models below are free on this endpoint. */
export const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';

/** Free vision models, in the order the page offers them. */
export const FREE_MODELS = [
  {
    id: 'glm-4.6v-flash',
    label: 'GLM-4.6V-Flash（免费，推荐）',
    supportsThinking: true,
  },
  {
    id: 'glm-4v-flash',
    label: 'GLM-4V-Flash（免费，稳定）',
    supportsThinking: false,
  },
];

/** Fallback used when the primary model is rate limited. */
export const DEFAULT_FALLBACK_MODEL = 'glm-4v-flash';

/** Settings defaults; also the shape `readConfig` always returns. */
export const DEFAULTS = {
  baseUrl: DEFAULT_BASE_URL,
  model: 'glm-4.6v-flash',
  fallbackModel: DEFAULT_FALLBACK_MODEL,
  /** Ask the model for its reasoning trace. Only sent to models that support it. */
  thinking: false,
  /** One request, milliseconds. */
  timeoutMs: 60000,
  /** Largest image accepted, bytes (before base64). */
  maxImageBytes: 10 * 1024 * 1024,
  /** Backoff retries per model on a capacity failure, before falling back. */
  retries: 2,
  /** Reuse a previous identical reading instead of calling the model again. */
  cache: true,
  /** Let an http(s) image reference point at loopback or a private range. */
  allowPrivateUrls: false,
  /** Tool name the model sees. */
  toolName: 'glm_read_image',
  /** Extra instruction appended to every prompt; empty by default. */
  systemPrompt: '',
  /**
   * Last-resort key storage, used only when this profile mounts no credential
   * store. The file is written mode 0600 and never leaves the machine.
   */
  apiKey: '',
};

/**
 * The harness home directory: `$DSH_HOME`, else `~/.dsh`.
 * @returns {string} absolute directory.
 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv;
  return join(homedir(), '.dsh');
}

/**
 * Absolute path of this plugin's settings file.
 * @returns {string} path.
 */
export function configPath() {
  return join(dshHome(), 'glm-free-image-read', 'config.json');
}

/**
 * Read the settings document, falling back to defaults for anything missing or
 * malformed. Never throws: a broken file must not take the tool down.
 * @returns {{settings: object, exists: boolean, error?: string}} current view.
 */
export async function readConfig() {
  const file = configPath();
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { settings: { ...DEFAULTS }, exists: false };
    return { settings: { ...DEFAULTS }, exists: false, error: String(error?.message ?? error) };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { settings: { ...DEFAULTS }, exists: true, error: `config.json 不是合法 JSON：${error.message}` };
  }
  return { settings: normalize(parsed), exists: true };
}

/**
 * Merge one partial patch into the stored settings and persist atomically.
 * @param {object} patch partial settings.
 * @returns {Promise<object>} the settings after the write.
 */
export async function writeConfig(patch) {
  const current = (await readConfig()).settings;
  const next = normalize({ ...current, ...patch });
  const file = configPath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await chmod(temp, 0o600).catch(() => {});
  await rename(temp, file);
  await chmod(file, 0o600).catch(() => {});
  return next;
}

/**
 * Coerce a stored document into the settings shape.
 * @param {object} raw parsed document.
 * @returns {object} settings with every field present and usable.
 */
export function normalize(raw) {
  const out = { ...DEFAULTS };
  if (raw === null || typeof raw !== 'object') return out;

  if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim() !== '') {
    out.baseUrl = trimUrl(raw.baseUrl);
  }
  if (typeof raw.model === 'string' && raw.model.trim() !== '') out.model = raw.model.trim();
  if (raw.fallbackModel === '' || typeof raw.fallbackModel === 'string') {
    out.fallbackModel = raw.fallbackModel.trim();
  }
  if (typeof raw.thinking === 'boolean') out.thinking = raw.thinking;
  if (Number.isFinite(raw.timeoutMs)) out.timeoutMs = clamp(raw.timeoutMs, 5000, 300000);
  if (Number.isFinite(raw.maxImageBytes)) {
    out.maxImageBytes = clamp(raw.maxImageBytes, 64 * 1024, 20 * 1024 * 1024);
  }
  if (Number.isFinite(raw.retries)) out.retries = clamp(raw.retries, 0, 3);
  if (typeof raw.cache === 'boolean') out.cache = raw.cache;
  if (typeof raw.allowPrivateUrls === 'boolean') out.allowPrivateUrls = raw.allowPrivateUrls;
  if (typeof raw.toolName === 'string' && /^[a-z][a-z0-9_]{1,60}$/.test(raw.toolName)) {
    out.toolName = raw.toolName;
  }
  if (typeof raw.systemPrompt === 'string') out.systemPrompt = raw.systemPrompt.slice(0, 4000);
  if (typeof raw.apiKey === 'string') out.apiKey = raw.apiKey.trim();
  return out;
}

/**
 * Normalize an endpoint so the request path can be appended blindly.
 * Accepts a bare origin, a `/api/paas/v4` base, or a full `.../chat/completions`.
 * @param {string} value user input.
 * @returns {string} a base URL without a trailing slash.
 */
export function trimUrl(value) {
  let url = String(value).trim();
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  return url;
}

/**
 * Where a request goes for this base URL.
 * @param {string} baseUrl normalized base.
 * @returns {string} the completions endpoint.
 */
export function completionsUrl(baseUrl) {
  return `${trimUrl(baseUrl)}/chat/completions`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}
