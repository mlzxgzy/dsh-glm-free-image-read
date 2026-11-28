/**
 * The agent-facing tool: one image in, one reading out.
 *
 * Registered as a raw JSON Schema definition (no dsh package import), because
 * the Host loads this bundle from a linked directory where `@deepseek-ai/*`
 * bare imports do not resolve. The registry accepts this shape.
 */
import { readImage, renderReading } from './read.js';
import { readConfig } from './store.js';

/** Failure members shared by every result this tool returns. */
const FAILURE = {
  ok: { type: 'boolean', description: 'False when the read failed; code and message say why.' },
  code: { type: 'string', description: 'Stable failure code (NO_KEY, AUTH, BUSY, BAD_IMAGE, TOO_LARGE, TIMEOUT, …).' },
  message: { type: 'string', description: 'What went wrong, in the user’s language.' },
  attempts: {
    type: 'array',
    description: 'Models that were tried, with their failure code, in order.',
    items: {
      type: 'object',
      additionalProperties: true,
      properties: {
        model: { type: 'string' },
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
};

const OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', description: 'True when a reading was produced.' },
    text: { type: 'string', description: 'The model’s description / transcription of the image.' },
    reasoning: { type: 'string', description: 'The model’s reasoning trace, when it supports one and thinking is on.' },
    model: { type: 'string', description: 'Model that produced the reading.' },
    usage: { type: 'object', additionalProperties: true, description: 'Token usage reported by the endpoint.' },
    elapsedMs: { type: 'number', description: 'Wall time of the request, milliseconds.' },
    prompt: { type: 'string', description: 'Question that was asked.' },
    source: { type: 'string', description: 'How the bytes arrived: file, url, data or attachment.' },
    bytes: { type: 'number', description: 'Size of the image, bytes.' },
    mediaType: { type: 'string', description: 'Detected image type.' },
    note: { type: 'string', description: 'A non-fatal remark, such as a fallback to the remote URL.' },
    ...FAILURE,
  },
};

/**
 * Build the tool definition.
 * @param {object} ctx plugin context.
 * @param {string} name tool name the model sees.
 * @returns {object} a registry-ready definition.
 */
export function visionTool(ctx, name) {
  return {
    name,
    description:
      'Read an image with a free GLM vision model (智谱 glm-4.6v-flash, falling back to glm-4v-flash). ' +
      'Use it whenever the user references a picture, screenshot, chart, diagram or scanned document that ' +
      'you cannot see yourself: pass a local path, an http(s) URL, or a data: URL, plus an optional question. ' +
      'Returns the description and any transcribed text. The endpoint and API key are configured once in ' +
      'Settings → 图片识图; a missing key is reported as NO_KEY, and a busy free model as BUSY.',

    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'The image: an absolute or workspace-relative file path, a file: URL, an http(s) URL, a data: URL, ' +
            'or an attachment-id (sha256:…) from a pasted image.',
        },
        prompt: {
          type: 'string',
          description:
            'What to ask about the image, e.g. "转录全部文字" or "这张图表说明了什么". Defaults to a detailed ' +
            'description with any visible text transcribed.',
        },
        model: {
          type: 'string',
          description: 'Override the configured model for this call. Only free models are meaningful here.',
        },
        thinking: {
          type: 'boolean',
          description:
            'Ask the model for its reasoning trace (glm-4.6v-flash only). Leave unset to use the setting.',
        },
      },
      required: ['path'],
    },

    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        if (value && value.ok === false) {
          const lines = [`识图失败 ${value.code ?? 'ERROR'}：${value.message ?? '未知错误'}`];
          if (Array.isArray(value.attempts) && value.attempts.length > 0) {
            lines.push(`已尝试：${value.attempts.map((a) => `${a.model} → ${a.code}`).join('，')}`);
          }
          return [{ type: 'text', text: lines.join('\n') }];
        }
        return [{ type: 'text', text: renderReading(value) }];
      },
    },

    timeoutMs: 180_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: 'generic',
      title: 'GLM 识图',
      kind: 'read',
      rawInput: args,
      ...(typeof args?.path === 'string' && !/^(https?|data):/i.test(args.path) && !/^sha256:/i.test(args.path)
        ? { locations: [{ path: args.path }] }
        : {}),
    }),

    async execute(args, exec) {
      if (typeof args?.path !== 'string' || args.path.trim() === '') {
        return { ok: false, code: 'NO_PATH', message: 'path 必须是图片路径、URL 或 data: URL。' };
      }
      try {
        const value = await readImage(ctx, {
          path: args.path,
          prompt: args.prompt,
          model: args.model,
          thinking: args.thinking,
          signal: exec?.signal,
        });
        return { ok: true, ...value };
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'ERROR';
        return {
          ok: false,
          code,
          message: error?.message ?? String(error),
          ...(Array.isArray(error?.attempts) ? { attempts: error.attempts } : {}),
        };
      }
    },
  };
}

/**
 * Register the tool under the configured name, replacing a previous
 * registration when the setting changes (the tool name is a setting).
 * @param {object} ctx plugin context.
 * @returns {Promise<() => void>} disposer of the current registration.
 */
export async function registerTool(ctx) {
  const { settings } = await readConfig();
  return ctx.tools.register(visionTool(ctx, settings.toolName));
}
