/**
 * Where the API key lives.
 *
 * Preferred home is the harness credential store: a durable record addressed
 * `<plugin scope>/<id>` keeps the secret out of every JSON file this plugin
 * writes, and rotating it takes effect on the next call without a restart.
 * Two fallbacks exist so the plugin still works on hosts with no store:
 * environment variables, then the settings document itself (mode 0600).
 */
import { readConfig, writeConfig } from './store.js';

/** Our credential record address; both halves are lowercase ids. */
export const SCOPE = 'dsh-glm-free-image-read';
export const RECORD_ID = 'api-key';

/** Environment names checked when no record is stored. */
export const ENV_NAMES = ['GLM_API_KEY', 'ZHIPU_API_KEY', 'ZHIPUAI_API_KEY', 'BIGMODEL_API_KEY'];

/** The record shape this plugin writes: `{ kind: 'api-key', key }`. */
function recordOf(key) {
  return { kind: 'api-key', key };
}

/**
 * Resolve the credential service, if this profile mounts one.
 * @param {object} ctx plugin context.
 * @returns {object|undefined} the service.
 */
function store(ctx) {
  const service = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  return service === undefined || service === null ? undefined : service;
}

/**
 * Read the configured key without disclosing it to the browser.
 * @param {object} ctx plugin context.
 * @returns {Promise<{key: string, source: 'record'|'env'|'config'|'none', envName?: string}>} the key.
 */
export async function resolveKey(ctx) {
  const service = store(ctx);
  if (service !== undefined && typeof service.readRecord === 'function') {
    try {
      const record = await service.readRecord(`${SCOPE}/${RECORD_ID}`);
      if (record !== undefined && record !== null) {
        if (record.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') {
          return { key: record.key, source: 'record' };
        }
        if (record.kind === 'api-key' && record.key === undefined) {
          // A record with no key is a deliberate statement that the route
          // authenticates from its environment; keep looking.
        }
      }
    } catch {
      // A broken store must not make the tool unusable; the fallbacks run.
    }
  }
  for (const name of ENV_NAMES) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim() !== '') {
      return { key: value.trim(), source: 'env', envName: name };
    }
  }
  const { settings } = await readConfig();
  if (typeof settings.apiKey === 'string' && settings.apiKey !== '') {
    return { key: settings.apiKey, source: 'config' };
  }
  return { key: '', source: 'none' };
}

/**
 * Store a key, preferring the credential record.
 * @param {object} ctx plugin context.
 * @param {string} key the secret.
 * @returns {Promise<{stored: 'record'|'config'}>} where it landed.
 */
export async function saveKey(ctx, key) {
  const service = store(ctx);
  if (service !== undefined && typeof service.modifyRecord === 'function') {
    await service.modifyRecord(`${SCOPE}/${RECORD_ID}`, async () => recordOf(key));
    return { stored: 'record' };
  }
  await writeConfig({ apiKey: key });
  return { stored: 'config' };
}

/**
 * Remove the stored key. Environment fallbacks then apply again.
 * @param {object} ctx plugin context.
 * @returns {Promise<void>} settles when the record is gone.
 */
export async function clearKey(ctx) {
  const service = store(ctx);
  if (service !== undefined && typeof service.deleteRecord === 'function') {
    try {
      await service.deleteRecord(`${SCOPE}/${RECORD_ID}`);
    } catch {
      // Absent already.
    }
  }
  await writeConfig({ apiKey: '' });
}

/**
 * A masked preview safe to send to the browser.
 * @param {string} key the secret.
 * @returns {string} e.g. `abcd…wxyz`.
 */
export function mask(key) {
  if (typeof key !== 'string' || key === '') return '';
  if (key.length <= 10) return `${key.slice(0, 2)}…`;
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/**
 * Settings view for the page: everything except the secret itself.
 * @param {object} ctx plugin context.
 * @returns {Promise<object>} the view.
 */
export async function keyStatus(ctx) {
  const resolved = await resolveKey(ctx);
  return {
    configured: resolved.key !== '',
    source: resolved.source,
    masked: mask(resolved.key),
    envName: resolved.envName,
  };
}
