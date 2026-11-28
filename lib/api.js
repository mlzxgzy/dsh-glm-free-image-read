/**
 * The Zhipu (BigModel) chat-completions client, cut down to what a vision read
 * needs: images plus a question, one blocking answer.
 *
 * Free models are shared capacity, so the endpoint answers `1305` ("current
 * demand is too high") with HTTP 429 under load. That is not a configuration
 * error, and retrying the same model rarely helps; the caller can name a second
 * free model to try instead, or ask for a few backed-off retries first.
 */
import { postJson } from './http.js';
import { completionsUrl } from './store.js';

/** Error codes that mean "try again / try another free model", not "fix config". */
const CAPACITY_CODES = new Set(['1302', '1303', '1305', '1308']);

/** Text the endpoint uses for the same condition. */
const CAPACITY_HINT = /访问量过大|稍后再试|rate.?limit|too many requests/i;

/**
 * One blocking chat request containing zero or more images.
 *
 * @param {object} request
 * @param {string} request.baseUrl normalized endpoint base.
 * @param {string} request.apiKey bearer token.
 * @param {string} request.model model id.
 * @param {string[]} request.images image payloads (bare base64 or http(s) URLs), in order.
 * @param {string} request.prompt the question.
 * @param {string} [request.systemPrompt] optional system instruction.
 * @param {boolean} [request.thinking] ask for the reasoning trace.
 * @param {boolean} [request.forceNoThinking] send `thinking: disabled` explicitly.
 * @param {number} [request.temperature] sampling temperature; 0 for repeatability.
 * @param {number} [request.seed] sampling seed.
 * @param {boolean} [request.json] ask for a JSON object response.
 * @param {number} request.timeoutMs deadline.
 * @param {AbortSignal} [request.signal] caller cancellation.
 * @returns {Promise<{content: string, reasoning: string, model: string, usage: object, ms: number, requestId: string}>}
 */
export async function complete(request) {
  const started = Date.now();

  const messages = [];
  if (typeof request.systemPrompt === 'string' && request.systemPrompt.trim() !== '') {
    messages.push({ role: 'system', content: request.systemPrompt.trim() });
  }
  const content = [];
  for (const image of request.images ?? []) {
    content.push({ type: 'image_url', image_url: { url: image } });
  }
  content.push({ type: 'text', text: request.prompt });
  messages.push({ role: 'user', content });

  const body = { model: request.model, messages, stream: false };
  if (request.thinking === true) body.thinking = { type: 'enabled' };
  else if (request.forceNoThinking === true) body.thinking = { type: 'disabled' };
  if (Number.isFinite(request.temperature)) body.temperature = request.temperature;
  if (Number.isFinite(request.seed)) body.seed = request.seed;
  if (request.json === true) body.response_format = { type: 'json_object' };

  let response;
  try {
    // `postJson` rather than `fetch`: the Host may wrap `globalThis.fetch` with
    // an in-process proxy for the agent's own model traffic, and that proxy
    // holds all egress on an upstream 429. Our reads are not that traffic.
    response = await postJson(completionsUrl(request.baseUrl), {
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      headers: {
        authorization: `Bearer ${request.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (error?.aborted === true) throw apiError('CANCELLED', '请求被取消');
    if (error?.timedOut === true) {
      throw apiError('TIMEOUT', `请求超时（${Math.round(request.timeoutMs / 1000)} 秒）。免费模型偶尔排队很久，稍后重试或换 glm-4v-flash。`);
    }
    throw apiError('NETWORK', `无法连接 ${request.baseUrl}：${error?.message ?? error}`);
  }

  const text = response.text;
  let payload;
  try {
    payload = text === '' ? {} : JSON.parse(text);
  } catch {
    throw apiError('BAD_RESPONSE', `接口返回了非 JSON 内容（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }

  if (payload?.error || response.status < 200 || response.status >= 300) {
    throw fromApiError(payload?.error, response.status, request.model);
  }

  const choice = payload?.choices?.[0];
  const answer = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  const reasoning = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
  if (answer.trim() === '' && reasoning.trim() === '') {
    throw apiError('EMPTY', `${request.model} 返回了空内容（finish_reason: ${choice?.finish_reason ?? '未知'}）。换个问法或换模型再试。`);
  }
  return {
    content: answer.trim(),
    reasoning: reasoning.trim(),
    model: typeof payload?.model === 'string' ? payload.model : request.model,
    usage: payload?.usage ?? {},
    ms: Date.now() - started,
    requestId: typeof payload?.id === 'string' ? payload.id : '',
  };
}

/**
 * Map an endpoint error envelope onto a stable code plus actionable text.
 * @param {object|undefined} error the `error` member.
 * @param {number} status HTTP status.
 * @param {string} model model that was asked.
 * @returns {Error & {code: string, retryable?: boolean}} the error.
 */
export function fromApiError(error, status, model) {
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? `HTTP ${status}`);

  if (CAPACITY_CODES.has(code) || status === 429 || CAPACITY_HINT.test(message)) {
    const wrapped = apiError('BUSY', `免费模型 ${model} 当前排队人数过多（${code || status}）。稍等片刻再试，或在设置里把备用模型设为 glm-4v-flash。`);
    wrapped.retryable = true;
    return wrapped;
  }
  if (code === '1000' || code === '1001' || code === '1002' || code === '1003' || status === 401) {
    return apiError('AUTH', `API Key 无效或已过期（${code || status}）。请在“设置 → 图片识图”里重新填写。`);
  }
  if (code === '1113' || code === '1110' || /余额不足|资源包/.test(message)) {
    return apiError('NO_QUOTA', `${model} 当前账号无可用资源（${code}）：${message}。本项目只使用免费模型，请把模型改成 glm-4.6v-flash 或 glm-4v-flash。`);
  }
  if (code === '1210' || code === '1214') {
    return apiError('BAD_IMAGE', `接口无法解析这张图片（${code}）：${message}。请确认是 PNG / JPEG / WebP / GIF，且文件未损坏。`);
  }
  if (status === 404) {
    return apiError('BAD_URL', `接口地址不对（HTTP 404）：请确认基础地址是 https://open.bigmodel.cn/api/paas/v4`);
  }
  if (status >= 500) {
    const wrapped = apiError('UPSTREAM', `智谱服务端错误（HTTP ${status}）：${message}`);
    wrapped.retryable = true;
    return wrapped;
  }
  return apiError('API', `${model} 调用失败（${code || status}）：${message}`);
}

/**
 * Build a coded error.
 * @param {string} code stable code.
 * @param {string} message user-facing text.
 * @returns {Error & {code: string}} the error.
 */
export function apiError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Whether a failure is worth retrying on another free model.
 * @param {unknown} error any thrown value.
 * @returns {boolean} true for capacity and upstream failures.
 */
export function shouldFallBack(error) {
  const code = error?.code;
  return code === 'BUSY' || code === 'UPSTREAM' || code === 'TIMEOUT' || error?.retryable === true;
}

/**
 * Whether a failure is worth retrying at all (same model, after a pause).
 * @param {unknown} error any thrown value.
 * @returns {boolean} true for capacity, upstream and network failures.
 */
export function isRetryable(error) {
  const code = error?.code;
  return error?.retryable === true || code === 'BUSY' || code === 'UPSTREAM' || code === 'TIMEOUT' || code === 'NETWORK';
}

/**
 * Wait, without outliving the caller.
 * @param {number} ms pause length.
 * @param {AbortSignal} [signal] caller cancellation.
 * @returns {Promise<void>} settles after the pause.
 */
export function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      const error = apiError('CANCELLED', '请求被取消');
      error.aborted = true;
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const error = apiError('CANCELLED', '请求被取消');
      error.aborted = true;
      reject(error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
