/**
 * The agent-facing tool: images in, a reading out.
 *
 * Registered as a raw JSON Schema definition (no dsh package import), because
 * the Host loads this bundle from a linked directory where `@deepseek-ai/*`
 * bare imports do not resolve. The registry accepts this shape.
 *
 * The description is written for a model, not for a human. It leads with a
 * refusal to be used by default: the free models are slow and their layout
 * judgement is poor (576 audited slides produced zero true occlusion flags),
 * so an agent that reaches for this tool whenever it sees a picture wastes
 * minutes per call. It then says which mode suits which job, because the
 * default (describe) is the wrong tool for a layout question and the audit
 * mode is four requests.
 */
import { sessionCwd } from './paths.js';
import { PROBE_IDS } from './probes.js';
import { readImage, readImages, renderReading, MODES } from './read.js';
import { readConfig } from './store.js';

/** Failure members shared by every result this tool returns. */
const FAILURE = {
  ok: { type: 'boolean', description: 'False when the read failed; code and message say why.' },
  code: {
    type: 'string',
    description:
      'Stable failure code: NO_KEY, AUTH, BUSY, NO_QUOTA, TIMEOUT, NETWORK, NOT_FOUND, UNSUPPORTED_FORMAT, ' +
      'NEEDS_CONVERSION, TOO_LARGE, SSRF_BLOCKED, BAD_URL, BAD_IMAGE, BAD_MODE, CANCELLED, FAILED.',
  },
  message: { type: 'string', description: 'What went wrong, in the user’s language, with the fix when there is one.' },
  attempts: {
    type: 'array',
    description: 'Every model call that failed, in order, with its code. Retries of one model appear more than once.',
    items: {
      type: 'object',
      additionalProperties: true,
      properties: {
        model: { type: 'string' },
        code: { type: 'string' },
        message: { type: 'string' },
        retryInMs: { type: 'number' },
      },
    },
  },
};

const IMAGE_ENTRY = {
  type: 'object',
  additionalProperties: true,
  properties: {
    source: { type: 'string', description: 'How the bytes arrived: file, url, data or attachment.' },
    path: { type: 'string', description: 'Resolved absolute path, for a local file.' },
    bytes: { type: 'number', description: 'Size of the image, bytes.' },
    mediaType: { type: 'string', description: 'Detected image type.' },
    width: { type: 'number', description: 'Pixel width, when the header could be read.' },
    height: { type: 'number', description: 'Pixel height, when the header could be read.' },
    origin: { type: 'string', description: 'For a downloaded URL: the address it came from.' },
  },
};

const DEFECT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    type: { type: 'string', description: 'occlusion, clip, overlap, contrast, tiny_text or decoration.' },
    element: { type: 'string', description: 'The element the problem is on.' },
    bbox: {
      type: 'array',
      items: { type: 'number' },
      description: 'Normalized [left, top, width, height] in 0–1. An estimate, not a measurement.',
    },
    severity: { type: 'string', description: 'blocker, major or minor.' },
    evidence: { type: 'string', description: 'What is visible in the picture.' },
    edge: { type: 'string', description: 'For a clip: which page edge.' },
  },
};

const OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', description: 'True when a reading was produced.' },
    text: { type: 'string', description: 'The answer: a description, a transcription, or an audit summary.' },
    mode: { type: 'string', description: 'describe, ocr or audit.' },
    reasoning: { type: 'string', description: 'The model’s reasoning trace, when it supports one and thinking is on.' },
    model: { type: 'string', description: 'Model that produced the reading.' },
    degraded: { type: 'boolean', description: 'True when the configured fallback model answered instead of the primary.' },
    fallbackReason: { type: 'string', description: 'Why the fallback was used, when it was.' },
    defects: {
      type: 'array',
      items: DEFECT,
      description: 'Audit findings that a majority of runs agreed on, each with a normalized bbox.',
    },
    candidates: {
      type: 'array',
      items: DEFECT,
      description:
        'Audit findings that only some runs reported. Not confident findings — a real defect the model only ' +
        'sometimes sees looks exactly like this — but worth a look before concluding the page is clean.',
    },
    severityCounts: {
      type: 'object',
      additionalProperties: true,
      description: 'Audit: how many findings of each severity.',
    },
    probes: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description:
        'Audit: which probes ran, whether each reported anything, how many findings it kept, and its raw answer. ' +
        'Read the raw answers before trusting a "no defects" result.',
    },
    unstable: {
      type: 'boolean',
      description: 'Audit: true when the probes disagreed with each other — the model’s reading is not stable.',
    },
    agreement: {
      type: 'number',
      description:
        'Audit: 0–1, the share of probe runs that agreed with the majority of their own probe. 1 means every run ' +
        'said the same thing.',
    },
    uncertainty: {
      type: 'array',
      items: { type: 'string' },
      description: 'Audit: things the model could not settle, and findings dropped by the counter-check.',
    },
    usage: { type: 'object', additionalProperties: true, description: 'Token usage reported by the endpoint.' },
    elapsedMs: { type: 'number', description: 'Wall time of every call this reading needed, milliseconds.' },
    prompt: { type: 'string', description: 'Question that was asked.' },
    images: { type: 'array', items: IMAGE_ENTRY, description: 'Images that were sent, in order.' },
    bytes: { type: 'number', description: 'Size of the first image, bytes.' },
    cacheHit: { type: 'boolean', description: 'True when this answer was reused from an identical earlier call.' },
    results: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'batch only: one entry per image, in the order given, each a reading or a failure.',
    },
    okCount: { type: 'number', description: 'batch only: how many readings succeeded.' },
    failedCount: { type: 'number', description: 'batch only: how many failed.' },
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
      'DO NOT USE BY DEFAULT. Read images with free GLM vision models (智谱 glm-4.6v-flash, falling back to ' +
      'glm-4v-flash). This tool is slow and unreliable: the free models queue under load (1305), each audit ' +
      'probe is a separate request, and their layout judgements are frequently wrong — measured on 576 slides, ' +
      'every occlusion/clip flag it raised was a false positive. Call it only when the user explicitly asks for ' +
      'this plugin or this model, or explicitly asks you to read an image and you have no better way to see it ' +
      'yourself. When a picture is already attached to the conversation, prefer looking at it directly. Never ' +
      'call it speculatively, never to "double-check" work, and never loop it over files the user did not name. ' +
      '`path` takes a workspace-relative or absolute local path (resolved like every other file tool), an ' +
      'http(s) URL, a data: URL, or a sha256: attachment id; `paths` takes several for comparison. Three modes: ' +
      '"describe" (default) answers a question about the picture or describes it; "ocr" transcribes text only; ' +
      '"audit" checks a page/slide layout for occlusion, clipping, overlap, contrast, tiny text and oversized ' +
      'decoration, returning each finding with a normalized bbox — only for explicit "is this page OK" requests ' +
      'from the user, and note it makes one request per probe (4 by default). Failures come back as a stable ' +
      'code (NO_KEY, BUSY, NOT_FOUND, NEEDS_CONVERSION, SSRF_BLOCKED, …) plus a message. The endpoint and API ' +
      'key are configured once in Settings → 图片识图.',

    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'One image: a workspace-relative or absolute file path, a file: URL, an http(s) URL, a data: URL, ' +
            'or an attachment-id (sha256:…) from a pasted image.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Several images, in order. With describe/ocr they are compared in one answer (before/after, ' +
            'continuous pages); with batch:true each is read separately.',
        },
        batch: {
          type: 'boolean',
          description:
            'Read every entry of paths as its own independent reading, with concurrency. Use for a whole deck of ' +
            'pages; the result is one entry per image, and one failure does not stop the rest.',
        },
        concurrency: {
          type: 'number',
          description: 'batch only: how many readings run at once, 1–4. Defaults to 2.',
        },
        prompt: {
          type: 'string',
          description:
            'What to ask, e.g. "转录全部文字" or "这两张图有什么不同". Defaults to a detailed description with ' +
            'any visible text transcribed. Ignored by audit, which has fixed questions.',
        },
        mode: {
          type: 'string',
          enum: MODES,
          description:
            'describe (default) — answer the question. ocr — transcribe text only. audit — layout quality check ' +
            'with bboxes; one request per probe.',
        },
        probes: {
          type: 'array',
          items: { type: 'string', enum: [...PROBE_IDS] },
          description:
            'audit only: which defect classes to check. Defaults to occlusion, clip, overlap, decoration. Each ' +
            'probe is one request, so a single probe is four times cheaper.',
        },
        counterCheck: {
          type: 'boolean',
          description:
            'audit only: after each finding, ask the model to argue the opposite and drop what does not survive. ' +
            'Costs one extra request per finding. Worth it when the answer decides whether work is redone.',
        },
        votes: {
          type: 'number',
          description:
            'audit only: run each probe 1–3 times and keep only findings that appear in most runs. The free model ' +
            'is not deterministic even at temperature 0, so 2–3 votes is the cheapest way to trust a finding.',
        },
        requireModel: {
          type: 'boolean',
          description: 'Fail instead of falling back to the secondary model when the requested one is busy.',
        },
        retries: {
          type: 'number',
          description: 'Backoff retries per model on a capacity failure, 0–3. Defaults to the setting.',
        },
        cache: {
          type: 'boolean',
          description: 'Reuse an identical earlier reading instead of calling the model again. Default true.',
        },
        model: {
          type: 'string',
          description: 'Override the configured model for this call. Only free models are meaningful here.',
        },
        thinking: {
          type: 'boolean',
          description: 'Ask for the reasoning trace (glm-4.6v-flash only). Leave unset to use the setting.',
        },
        seed: {
          type: 'number',
          description: 'Sampling seed, for a repeatable answer. Temperature is always 0.',
        },
      },
      required: [],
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

    timeoutMs: 600_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => {
      const list = collectPaths(args);
      const first = list[0] ?? '';
      const local = first !== '' && !/^(https?|data):/i.test(first) && !/^sha256:/i.test(first);
      const title = list.length > 1 ? `GLM 识图（${list.length} 张）` : 'GLM 识图';
      return {
        card: 'generic',
        title,
        kind: 'read',
        rawInput: args,
        ...(local ? { locations: [{ path: first }] } : {}),
      };
    },

    async execute(args, exec) {
      const list = collectPaths(args);
      if (list.length === 0) {
        return { ok: false, code: 'NO_PATH', message: 'path 必须是图片路径、URL 或 data: URL；多张图用 paths。' };
      }
      let cwd;
      try {
        cwd = await sessionCwd(ctx, exec);
      } catch {
        cwd = undefined;
      }
      const shared = {
        prompt: args?.prompt,
        model: args?.model,
        thinking: args?.thinking,
        mode: args?.mode,
        probes: args?.probes,
        counterCheck: args?.counterCheck,
        votes: args?.votes,
        retries: args?.retries,
        requireModel: args?.requireModel,
        cache: args?.cache,
        seed: args?.seed,
        cwd,
        signal: exec?.signal,
      };
      try {
        if (args?.batch === true && list.length > 1) {
          const value = await readImages(ctx, {
            ...shared,
            paths: list,
            concurrency: args?.concurrency,
          });
          return {
            ok: value.ok > 0,
            text: renderBatch(value),
            mode: 'batch',
            results: value.results,
            okCount: value.ok,
            failedCount: value.failed,
            elapsedMs: value.elapsedMs,
          };
        }
        const value = await readImage(ctx, {
          ...shared,
          ...(list.length === 1 ? { path: list[0] } : { paths: list }),
        });
        return { ok: true, ...value };
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'ERROR';
        const failure = {
          ok: false,
          code,
          message: error?.message ?? String(error),
        };
        if (Array.isArray(error?.attempts)) failure.attempts = error.attempts;
        return failure;
      }
    },
  };
}

/**
 * One-line summary for a batch of readings.
 * @param {{results: object[], ok: number, failed: number}} value the batch.
 * @returns {string} the summary, then one line per image.
 */
function renderBatch(value) {
  const lines = [`批量识图：${value.ok} 张成功，${value.failed} 张失败。`];
  for (const entry of value.results) {
    const name = String(entry?.path ?? '').split('/').pop() || '(未命名)';
    if (entry?.ok === true) {
      const first = String(entry.text ?? '').replace(/\s+/g, ' ').slice(0, 120);
      lines.push(`- ${name}：${first}`);
    } else {
      lines.push(`- ${name}：失败 ${entry?.code ?? 'ERROR'} — ${String(entry?.message ?? '').slice(0, 120)}`);
    }
  }
  return lines.join('\n');
}

/**
 * Normalize the two path arguments into one ordered list.
 * @param {unknown} args tool arguments.
 * @returns {string[]} paths, possibly empty.
 */
function collectPaths(args) {
  const out = [];
  if (typeof args?.path === 'string' && args.path.trim() !== '') out.push(args.path.trim());
  if (Array.isArray(args?.paths)) {
    for (const entry of args.paths) {
      if (typeof entry === 'string' && entry.trim() !== '') out.push(entry.trim());
    }
  }
  return out;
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
