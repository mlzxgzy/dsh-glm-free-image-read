/**
 * A small in-process cache for finished readings.
 *
 * Re-reading the same screenshot twice in one session is common (an agent asks
 * "转录文字", then "这个按钮写的是什么"), and each read costs a queue slot on a
 * shared free model. The key is the image bytes plus everything that changes the
 * answer — prompt, model, mode, probes — so a hit is provably the same question.
 *
 * Only successes are stored: caching a BUSY failure would hide the model coming
 * back.
 */
import { createHash } from 'node:crypto';

/** Entries kept before the oldest is dropped. */
const MAX_ENTRIES = 200;

/** Insertion-ordered, which makes the first key the oldest. */
const entries = new Map();

/**
 * Hash the exact image bytes plus the request shape.
 * @param {Buffer[]} buffers image contents, in order.
 * @param {object} shape what else decides the answer.
 * @returns {string} a hex digest.
 */
export function cacheKey(buffers, shape) {
  const hash = createHash('sha256');
  for (const buffer of buffers) {
    hash.update(String(buffer.length));
    hash.update(buffer);
  }
  hash.update(
    JSON.stringify({
      prompt: shape.prompt ?? '',
      model: shape.model ?? '',
      mode: shape.mode ?? '',
      probes: shape.probes ?? [],
      counter: shape.counterCheck === true,
      // `votes` changes the answer: a finding reported once in three runs is
      // dropped, so a one-vote entry must never satisfy a three-vote request.
      votes: shape.votes ?? 1,
      system: shape.systemPrompt ?? '',
    }),
  );
  return hash.digest('hex');
}

/**
 * Read a cached reading.
 * @param {string} key digest.
 * @returns {object|undefined} a deep copy, or undefined.
 */
export function get(key) {
  const hit = entries.get(key);
  if (hit === undefined) return undefined;
  // Re-insert so the entry counts as fresh.
  entries.delete(key);
  entries.set(key, hit);
  return structuredClone(hit);
}

/**
 * Store a successful reading.
 * @param {string} key digest.
 * @param {object} value the reading.
 * @returns {void}
 */
export function put(key, value) {
  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done !== true) entries.delete(oldest.value);
  }
  entries.set(key, structuredClone(value));
}

/** Number of cached readings, for the settings page. */
export function size() {
  return entries.size;
}

/** Drop everything (used when settings change in a way that can alter answers). */
export function clear() {
  entries.clear();
}
