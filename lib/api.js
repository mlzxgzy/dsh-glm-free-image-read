/**
 * The Zhipu (BigModel) chat-completions client, cut down to what a vision read
 * needs: one image, one question, a streamed answer.
 *
 * Free models are shared capacity, so the endpoint answers `1305` ("current
 * demand is too high") with HTTP 429 under load. That is not a configuration
 * error, and retrying the same model rarely helps; the caller can name a second
 * free model to try instead.
 */
import { completionsUrl } from './store.js';

/** Error codes that mean "try again / try another free model", not "fix config". */
const CAPACITY_CODES = new Set(['1302', '1303', '1305', '1308']);

/** Text the endpoint uses for the same condition. */
const CAPACITY_HINT = /访问量过大|稍后再试|rate.?limit|too many requests/i;

/**
 * One blocking vision request.
 *
 * @param {object} request
 * @param {string} request.baseUrl normalized endpoint base.
 * @param {string} request.apiKey bearer token.
 * @param {string} request.model model id.
 * @param {string} request.imageUrl `data:` URL or http(s) URL.
 * @param {string} request.prompt the question.
 * @param {string} [request.systemPrompt] optional system instruction.
 * @param {boolean} [request.thinking] ask for the reasoning trace.
 * @param {boolean} [request.forceNoThinking] send `thinking: disabled` explicitly.
 * @param {number} request.timeoutMs deadline.
 * @param {AbortSignal} [request.signal] caller cancellation.
 * @returns {Promise<{content: string, reasoning: string, model: string, usage: object, ms: number}>}
 */
export async function complete(request) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), request.timeoutMs);
  const relay = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener('abort', relay, { once: true });

  const messages = [];
  if (typeof request.systemPrompt === 'string' && request.systemPrompt.trim() !== '') {
    messages.push({ role: 'system', content: request.systemPrompt.trim() });
  }
  messages.push({
    role: 'user',
    content: [
      { type: 'image_url', image_url: { url: request.imageUrl } },
      { type: 'text', text: request.prompt },
    ],
  });

  const body = { model: request.model, messages, stream: false };
  if (request.thinking === true) body.thinking = { type: 'enabled' };
  else if (request.forceNoThinking === true) body.thinking = { type: 'disabled' };

  let response;
  try {
    response = await fetch(completionsUrl(request.baseUrl), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${request.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    const reason = controller.signal.reason;
    if (reason && String(reason.message ?? reason).includes('超时')) {
      throw apiError('TIMEOUT', `请求超时（${Math.round(request.timeoutMs / 1000)} 秒）。免费模型偶尔排队很久，稍后重试或换 glm-4v-flash。`);
    }
    if (request.signal?.aborted) throw apiError('CANCELLED', '请求被取消');
    throw apiError('NETWORK', `无法连接 ${request.baseUrl}：${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', relay);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text === '' ? {} : JSON.parse(text);
  } catch {
    throw apiError('BAD_RESPONSE', `接口返回了非 JSON 内容（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }

  if (payload?.error || !response.ok) {
    throw fromApiError(payload?.error, response.status, request.model);
  }

  const choice = payload?.choices?.[0];
  const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  const reasoning = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
  if (content.trim() === '' && reasoning.trim() === '') {
    throw apiError('EMPTY', `${request.model} 返回了空内容（finish_reason: ${choice?.finish_reason ?? '未知'}）。换个问法或换模型再试。`);
  }
  return {
    content: content.trim(),
    reasoning: reasoning.trim(),
    model: typeof payload?.model === 'string' ? payload.model : request.model,
    usage: payload?.usage ?? {},
    ms: Date.now() - started,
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
