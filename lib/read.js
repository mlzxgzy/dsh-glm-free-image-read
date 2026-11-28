/**
 * The one image-reading operation, shared by the agent tool and the settings
 * page's "try it" button.
 */
import { shouldFallBack, complete } from './api.js';
import { resolveKey } from './credentials.js';
import { loadImage } from './image.js';
import { readConfig } from './store.js';

/** Instruction used when the caller gives no focus at all. */
const DEFAULT_PROMPT = '请详细描述这张图片的内容。如果图里有文字，逐字转录。';

/**
 * Read one image.
 *
 * @param {object} ctx plugin context.
 * @param {object} input call arguments.
 * @param {string} input.path local path, file: URL, http(s) URL, or data: URL.
 * @param {string} [input.prompt] focus for the reading.
 * @param {string} [input.model] model override; defaults to the settings.
 * @param {boolean} [input.thinking] override the settings' reasoning switch.
 * @param {AbortSignal} [input.signal] caller cancellation.
 * @returns {Promise<object>} the reading plus what was sent where.
 */
export async function readImage(ctx, input) {
  const { settings } = await readConfig();
  const resolved = await resolveKey(ctx);
  if (resolved.key === '') {
    throw readError(
      'NO_KEY',
      '还没有配置 API Key。打开「设置 → 图片识图」，填写智谱开放平台的 API Key 后即可使用。',
    );
  }

  const prompt = typeof input.prompt === 'string' && input.prompt.trim() !== '' ? input.prompt.trim() : DEFAULT_PROMPT;
  const primary = typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : settings.model;
  const fallback =
    settings.fallbackModel !== '' && settings.fallbackModel !== primary ? settings.fallbackModel : '';

  const image = await loadImage(input.path, {
    maxBytes: settings.maxImageBytes,
    timeoutMs: settings.timeoutMs,
    signal: input.signal,
  });

  const thinking = typeof input.thinking === 'boolean' ? input.thinking : settings.thinking;
  const request = {
    baseUrl: settings.baseUrl,
    apiKey: resolved.key,
    imageUrl: image.url,
    prompt,
    systemPrompt: settings.systemPrompt,
    thinking,
    // An explicit `disabled` keeps the slower reasoning pass off on 4.6V for
    // a plain description; only send it when the model is known to accept it.
    forceNoThinking: thinking === false && supportsThinking(primary),
    timeoutMs: settings.timeoutMs,
    signal: input.signal,
  };

  const attempts = [];
  let result;
  try {
    result = await complete({ ...request, model: primary });
  } catch (error) {
    attempts.push({ model: primary, code: error?.code ?? 'ERROR', message: error?.message ?? String(error) });
    if (fallback === '' || !shouldFallBack(error)) throw withAttempts(error, attempts);
    try {
      result = await complete({
        ...request,
        model: fallback,
        forceNoThinking: thinking === false && supportsThinking(fallback),
      });
    } catch (second) {
      attempts.push({ model: fallback, code: second?.code ?? 'ERROR', message: second?.message ?? String(second) });
      const merged = readError(
        'FAILED',
        `两个免费模型都没能完成识图。\n- ${primary}: ${error?.message ?? error}\n- ${fallback}: ${second?.message ?? second}`,
      );
      merged.attempts = attempts;
      throw merged;
    }
  }

  const reading = {
    text: result.content,
    reasoning: result.reasoning,
    model: result.model,
    usage: result.usage,
    elapsedMs: result.ms,
    prompt,
    source: image.source,
    bytes: image.bytes,
    mediaType: image.mediaType,
    attempts,
  };
  // The registry rejects a tool value that is not losslessly JSON: an own
  // property holding `undefined` counts as a loss, so `note` appears only when
  // there is something to say.
  if (typeof image.note === 'string' && image.note !== '') reading.note = image.note;
  return reading;
}

/**
 * Render a reading for the agent and for any plain-text consumer.
 * @param {object} value a successful read.
 * @returns {string} markdown-ish text.
 */
export function renderReading(value) {
  const lines = [value.text];
  const meta = [`模型 ${value.model}`];
  if (typeof value.bytes === 'number') meta.push(`${(value.bytes / 1024).toFixed(0)} KB`);
  if (typeof value.elapsedMs === 'number') meta.push(`${(value.elapsedMs / 1000).toFixed(1)} 秒`);
  lines.push('', `— ${meta.join('，')}`);
  if (value.note) lines.push(`注意：${value.note}`);
  if (value.attempts.length > 0) {
    lines.push(`备用链：${value.attempts.map((a) => `${a.model} → ${a.code}`).join('，')}`);
  }
  return lines.join('\n');
}

/**
 * Whether a model accepts the `thinking` request field.
 * @param {string} model model id.
 * @returns {boolean} true only for the 4.6V family.
 */
export function supportsThinking(model) {
  return /glm-4\.6v/i.test(model);
}

/**
 * Build a coded read error.
 * @param {string} code stable code.
 * @param {string} message user-facing text.
 * @returns {Error & {code: string}} the error.
 */
export function readError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Attach the per-model attempts to a failure without losing its code.
 * @param {unknown} error the original failure.
 * @param {object[]} attempts what was tried.
 * @returns {Error} the same failure, annotated.
 */
function withAttempts(error, attempts) {
  const wrapped = error instanceof Error ? error : readError('ERROR', String(error));
  if (wrapped.code === undefined) wrapped.code = 'ERROR';
  wrapped.attempts = attempts;
  return wrapped;
}
