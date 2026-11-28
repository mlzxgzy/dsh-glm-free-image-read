/**
 * The image-reading operations, shared by the agent tool and the settings
 * page's "try it" button.
 *
 * Three shapes of work live here:
 *
 * - `describe` (default) and `ocr`: one question about one or more images.
 * - `audit`: a page-quality audit. It runs one *focused* question per defect
 *   class instead of one broad question, because probing showed the free model
 *   answers "no defects" to a broad JSON question on pages that plainly have
 *   them, while a single focused question gets a real answer. An optional
 *   counter-check asks the model to argue the opposite and drops findings that
 *   do not survive it.
 *
 * Every model call goes through {@link callModels}, which owns the retry,
 * fallback and `requireModel` semantics so all three shapes behave alike.
 */
import { isRetryable, pause, shouldFallBack, complete } from './api.js';
import * as cache from './cache.js';
import { resolveKey } from './credentials.js';
import { loadImage } from './image.js';
import { extractJson, probePrompt, PROBES, DEFAULT_PROBES, toDefect, counterQuestion } from './probes.js';
import { readConfig } from './store.js';

/** Instruction used when the caller gives no focus at all. */
const DEFAULT_PROMPT = '请详细描述这张图片的内容。如果图里有文字，逐字转录。';

/** Prompt used by `ocr` when the caller gives none. */
const DEFAULT_OCR_PROMPT = '逐字转录图中所有可见文字，保留原有的分行与层级。';

/** Backoff schedule between retries of the same model, milliseconds. */
const BACKOFF = [2000, 5000, 10000];

/** Modes this module implements. */
export const MODES = ['describe', 'ocr', 'audit'];

/**
 * Read one or more images.
 *
 * @param {object} ctx plugin context.
 * @param {object} input call arguments.
 * @param {string} [input.path] one local path, file: URL, http(s) URL, data: URL or attachment id.
 * @param {string[]} [input.paths] several of those; `audit` compares them in order.
 * @param {string} [input.prompt] focus for the reading.
 * @param {string} [input.model] model override; defaults to the settings.
 * @param {boolean} [input.thinking] override the settings' reasoning switch.
 * @param {'describe'|'ocr'|'audit'} [input.mode] what kind of answer is wanted.
 * @param {string[]} [input.probes] audit probes to run (occlusion, clip, overlap, contrast, tiny_text, decoration).
 * @param {boolean} [input.counterCheck] audit: re-ask each finding's opposite.
 * @param {number} [input.retries] retries per model on a capacity failure.
 * @param {boolean} [input.requireModel] fail instead of falling back.
 * @param {boolean} [input.cache] reuse a previous identical reading.
 * @param {string} [input.cwd] directory relative paths start at.
 * @param {AbortSignal} [input.signal] caller cancellation.
 * @returns {Promise<object>} the reading plus what was sent where.
 */
export async function readImage(ctx, input) {
  // The caller's own arguments are checked before anything else: a typo in
  // `mode` should not be reported as a missing API key.
  const mode = normalizeMode(input.mode);
  const list = normalizePaths(input);
  if (list.length === 0) throw readError('NO_PATH', 'path 必须是图片路径、URL 或 data: URL。');

  const { settings } = await readConfig();
  const resolved = await resolveKey(ctx);
  if (resolved.key === '') {
    throw readError(
      'NO_KEY',
      '还没有配置 API Key。打开「设置 → 图片识图」，填写智谱开放平台的 API Key 后即可使用。',
    );
  }

  const primary = typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : settings.model;
  const chain = modelChain(primary, settings, input.requireModel === true);
  const retries = clampRetries(input.retries ?? settings.retries);
  const thinking = typeof input.thinking === 'boolean' ? input.thinking : settings.thinking;

  const images = [];
  for (const path of list) {
    images.push(
      await loadImage(path, {
        maxBytes: settings.maxImageBytes,
        timeoutMs: settings.timeoutMs,
        signal: input.signal,
        cwd: input.cwd,
        allowPrivateUrls: settings.allowPrivateUrls,
      }),
    );
  }

  const prompt = resolvePrompt(mode, input.prompt, images.length);
  const useCache = input.cache !== false && settings.cache && images.every((image) => isBase64(image.url));
  const key = useCache
    ? cache.cacheKey(
        images.map((image) => Buffer.from(image.url, 'base64')),
        {
          prompt,
          model: chain[0],
          mode,
          probes: mode === 'audit' ? normalizeProbes(input.probes) : [],
          counterCheck: input.counterCheck === true,
          votes: mode === 'audit' ? normalizeVotes(input.votes) : 1,
          systemPrompt: settings.systemPrompt,
        },
      )
    : '';

  if (useCache) {
    const hit = cache.get(key);
    if (hit !== undefined) return { ...hit, cacheHit: true };
  }

  const shared = {
    baseUrl: settings.baseUrl,
    apiKey: resolved.key,
    systemPrompt: settings.systemPrompt,
    thinking,
    timeoutMs: settings.timeoutMs,
    temperature: input.temperature ?? 0,
    signal: input.signal,
  };

  const started = Date.now();
  const attempts = [];
  const reading =
    mode === 'audit'
      ? await audit(shared, images, chain, attempts, retries, {
          probes: normalizeProbes(input.probes),
          counterCheck: input.counterCheck === true,
          votes: normalizeVotes(input.votes),
          seed: seeded(input.seed),
        })
      : await answer(shared, images, chain, attempts, retries, {
          prompt,
          // No `response_format` for either mode: asking for a JSON object on a
          // transcription returns `{"answer":"…"}` instead of the text, and on
          // a description it costs accuracy for nothing.
          json: false,
          seed: seeded(input.seed),
        });

  const value = {
    ...reading,
    mode,
    prompt,
    images: images.map(describeImage),
    attempts,
    elapsedMs: Date.now() - started,
    ...degraded(chain, reading.model, attempts),
  };
  // The registry rejects a tool value that is not losslessly JSON: an own
  // property holding `undefined` counts as a loss, so a note appears only when
  // there is something to say.
  const notes = images.map((image) => image.note).filter((note) => typeof note === 'string' && note !== '');
  if (notes.length > 0) value.note = notes.join('；');
  if (value.requestId === undefined || value.requestId === '') delete value.requestId;
  if (useCache) cache.put(key, value);
  return value;
}

/**
 * Read several images independently, with bounded concurrency.
 *
 * This is the audit-a-deck case: 671 pages cannot be read one call at a time.
 * Each image is its own reading (its own prompt and report); failures do not
 * abort the batch, they become a result entry with `ok: false`.
 *
 * @param {object} ctx plugin context.
 * @param {object} input
 * @param {string[]} input.paths images to read.
 * @param {number} [input.concurrency] parallel reads, 1–4; defaults to 2.
 * @param {object} [rest] any other {@link readImage} argument, applied to each.
 * @returns {Promise<{results: object[], ok: number, failed: number, elapsedMs: number}>} the batch.
 */
export async function readImages(ctx, input) {
  const started = Date.now();
  const paths = Array.isArray(input.paths) ? input.paths.filter((p) => typeof p === 'string' && p.trim() !== '') : [];
  const limit = Math.min(4, Math.max(1, Math.round(input.concurrency ?? 2)));
  const results = new Array(paths.length);
  let next = 0;

  /**
   * Take the next index, so workers never collide.
   * @returns {number} an index, or -1 when the list is done.
   */
  function claim() {
    const index = next;
    next += 1;
    return index < paths.length ? index : -1;
  }

  async function worker() {
    for (;;) {
      const index = claim();
      if (index === -1) return;
      try {
        results[index] = {
          ok: true,
          path: paths[index],
          ...(await readImage(ctx, { ...input, paths: undefined, path: paths[index], concurrency: undefined })),
        };
      } catch (error) {
        const entry = {
          ok: false,
          path: paths[index],
          code: typeof error?.code === 'string' ? error.code : 'ERROR',
          message: error?.message ?? String(error),
        };
        if (Array.isArray(error?.attempts)) entry.attempts = error.attempts;
        results[index] = entry;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, () => worker()));
  const ok = results.filter((entry) => entry?.ok === true).length;
  return { results, ok, failed: paths.length - ok, elapsedMs: Date.now() - started };
}

/**
 * Answer one question about one or more images.
 * @param {object} shared request shape common to every call.
 * @param {object[]} images loaded images.
 * @param {string[]} chain models to try.
 * @param {object[]} attempts accumulator for the report.
 * @param {number} retries retries per model.
 * @param {{prompt: string, json: boolean, seed?: number}} shape the question.
 * @returns {Promise<object>} the reading.
 */
async function answer(shared, images, chain, attempts, retries, shape) {
  const result = await callModels(
    { ...shared, images: images.map((image) => image.url), prompt: shape.prompt, json: shape.json, seed: shape.seed },
    chain,
    attempts,
    retries,
  );
  const value = {
    text: result.content,
    model: result.model,
    usage: result.usage,
    requestId: result.requestId,
  };
  if (result.reasoning !== '') value.reasoning = result.reasoning;
  return value;
}

/**
 * Run the audit probes and merge what they find.
 * @param {object} shared request shape common to every call.
 * @param {object[]} images loaded images, in comparison order.
 * @param {string[]} chain models to try.
 * @param {object[]} attempts accumulator.
 * @param {number} retries retries per model.
 * @param {{probes: string[], counterCheck: boolean, seed?: number}} shape audit options.
 * @returns {Promise<object>} the audit report.
 */
async function audit(shared, images, chain, attempts, retries, shape) {
  const defects = [];
  const candidates = [];
  const uncertainty = [];
  const perProbe = [];
  let model = '';
  let requestId = '';
  const comparison = images.length > 1;

  for (const probeId of shape.probes) {
    const label = PROBES[probeId]?.label ?? probeId;
    const prompt = comparison
      ? `${comparisonPrefix(images.length)}\n\n先分别检查每一张图，再合并结论。\n\n${probePrompt(probeId)}`
      : probePrompt(probeId);

    // Several independent runs of the same probe. The free model is not
    // deterministic even at temperature 0, so a finding has to survive the
    // vote to be reported — this is the cheapest defence against a freak
    // answer, and it also gives `agreement`.
    const runs = [];
    let failure;
    for (let vote = 0; vote < shape.votes; vote += 1) {
      try {
        const result = await callModels(
          { ...shared, images: images.map((image) => image.url), prompt, json: false, seed: shape.seed },
          chain,
          attempts,
          retries,
        );
        model = result.model;
        if (result.requestId !== '') requestId = result.requestId;
        runs.push(result.content);
      } catch (error) {
        if (error?.code === 'NO_KEY' || error?.code === 'AUTH' || error?.code === 'CANCELLED') throw error;
        failure = error;
        break;
      }
    }

    if (runs.length === 0) {
      uncertainty.push(`${label}：这一项没有完成（${failure?.code ?? 'ERROR'}）。`);
      perProbe.push({ probe: probeId, ok: false, code: failure?.code ?? 'ERROR' });
      continue;
    }

    const parsed = runs.map((text) => extractJson(text));
    const occurrences = countItems(parsed, probeId);
    const threshold = Math.floor(runs.length / 2) + 1;
    const accepted = [];
    for (const entry of occurrences) {
      if (entry.count < threshold) {
        // Not discarded: a real defect the model only sometimes sees is still
        // worth showing, it just must not count as a confident finding.
        candidates.push({ ...entry.defect, votes: `${entry.count}/${runs.length}` });
        uncertainty.push(
          `${label}：「${entry.defect.element}」只在 ${runs.length} 次里出现 ${entry.count} 次，未达多数，放进了 candidates。`,
        );
        continue;
      }
      if (shape.counterCheck) {
        const verdict = await counter(shared, images, chain, attempts, retries, label, entry.defect);
        if (verdict === 'refuted') {
          uncertainty.push(`${label}：「${entry.defect.element}」在反问后不成立，已丢弃。`);
          continue;
        }
        if (verdict === 'unknown') uncertainty.push(`${label}：「${entry.defect.element}」反问未能验证，保留但降低可信度。`);
      }
      accepted.push(entry.defect);
    }
    defects.push(...accepted);
    if (parsed.every((value) => value === undefined)) {
      uncertainty.push(`${label}：模型没有给出可解析的结论，只保留了原文。`);
    }
    const foundVotes = parsed.filter((value) => value?.found === true || (Array.isArray(value?.items) && value.items.length > 0)).length;
    // The raw answer is kept even when it parsed: on a free model the prose is
    // often more informative than the JSON, and a caller checking the checker
    // needs the sentence the finding came from.
    perProbe.push({
      probe: probeId,
      ok: true,
      found: foundVotes * 2 > runs.length,
      votes: runs.length,
      foundVotes,
      kept: accepted.length,
      answer: runs[0].slice(0, 1200),
    });
  }

  const counts = { blocker: 0, major: 0, minor: 0 };
  for (const defect of defects) counts[defect.severity] = (counts[defect.severity] ?? 0) + 1;

  const answered = perProbe.filter((entry) => entry.ok === true);
  const foundCount = answered.filter((entry) => entry.found === true).length;
  // How many probes agreed with themselves across their runs: 1 means every
  // run of every probe said the same thing, <1 means some probe flip-flopped.
  const voteTotal = answered.reduce((sum, entry) => sum + (entry.votes ?? 1), 0);
  const voteAgree = answered.reduce((sum, entry) => {
    const votes = entry.votes ?? 1;
    const foundVotes = entry.foundVotes ?? (entry.found === true ? votes : 0);
    return sum + Math.max(foundVotes, votes - foundVotes);
  }, 0);
  const agreement = voteTotal === 0 ? 1 : Math.round((voteAgree / voteTotal) * 1000) / 1000;
  return {
    text: summarizeAudit(defects, candidates, counts, shape.probes, answered.length, foundCount),
    model,
    requestId,
    defects,
    ...(candidates.length > 0 ? { candidates } : {}),
    severityCounts: counts,
    probes: perProbe,
    uncertainty,
    // Unstable has two causes and both matter: the probes disagreed with each
    // other, or a probe disagreed with itself across its runs. The second is
    // invisible in `defects` (a finding can be voted away) yet means the same
    // thing — the page is at the edge of what this model can judge.
    unstable: (foundCount > 0 && foundCount < answered.length) || agreement < 1,
    agreement,
    // No numeric score at all, on purpose: on the pages this was tested
    // against the model scored a visibly broken slide 9/10 and a clean one
    // 7/10, so a score would be noise presented as a measurement. The field is
    // absent rather than null — the registry validates the output schema, and
    // a nullable number would still be a number to it.
  };
}


/**
 * Count how often each finding was reported across the runs of one probe.
 *
 * Two answers name the same defect when their element names overlap after
 * light normalization: the model rewords ("准备环节卡片" / "准备环境卡片")
 * between runs, and an exact match would throw away real agreement.
 *
 * @param {object[]} parsed one parsed answer per run, possibly undefined.
 * @param {string} probeId the defect class.
 * @returns {{defect: object, count: number}[]} findings in first-seen order.
 */
function countItems(parsed, probeId) {
  const out = [];
  for (const answer of parsed) {
    const raw = Array.isArray(answer?.items) ? answer.items : [];
    const seen = new Set();
    for (const item of raw.slice(0, 8)) {
      const defect = toDefect(item, probeId);
      const key = normalizeElement(defect.element);
      if (key === '' || seen.has(key)) continue;
      seen.add(key);
      const match = out.find((entry) => entry.key === key || similar(entry.key, key));
      if (match === undefined) out.push({ key, defect, count: 1 });
      else match.count += 1;
    }
  }
  return out.map((entry) => ({ defect: entry.defect, count: entry.count }));
}

/**
 * Strip punctuation and digits that change between runs of the same finding.
 * @param {string} element reported element name.
 * @returns {string} a comparison key.
 */
function normalizeElement(element) {
  return String(element)
    .replace(/[\s·・,，。:：;；、()（）[\]【】"'“”]/g, '')
    .replace(/[0-9０-９]+/g, '')
    .trim();
}

/**
 * Whether two element keys are the same thing under a rewording.
 * @param {string} a first key.
 * @param {string} b second key.
 * @returns {boolean} true when one contains the other and the overlap is large.
 */
function similar(a, b) {
  if (a === '' || b === '') return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && long.includes(short) && short.length / long.length >= 0.5;
}

/**
 * How many independent runs of each probe; one when the caller does not ask.
 * @param {unknown} value caller input.
 * @returns {number} 1–3.
 */
function normalizeVotes(value) {
  if (!Number.isFinite(value)) return 1;
  return Math.min(3, Math.max(1, Math.round(value)));
}

/**
 * Ask the opposite question about one finding.
 * @param {object} shared request shape.
 * @param {object[]} images the images under audit.
 * @param {string[]} chain models to try.
 * @param {object[]} attempts accumulator.
 * @param {number} retries retries per model.
 * @param {string} label probe label for the message.
 * @param {object} defect the finding to test.
 * @returns {Promise<'holds'|'refuted'|'unknown'>} the verdict.
 */
async function counter(shared, images, chain, attempts, retries, label, defect) {
  const finding = `${defect.element}：${defect.evidence}`;
  try {
    const result = await callModels(
      { ...shared, images: images.map((image) => image.url), prompt: counterQuestion(label, finding), json: false },
      chain,
      attempts,
      retries,
    );
    const parsed = extractJson(result.content);
    if (parsed?.holds === false) return 'refuted';
    if (parsed?.holds === true) return 'holds';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Try the models in order, with backoff, per the fallback policy.
 *
 * @param {object} request {@link complete} arguments except `model`.
 * @param {string[]} chain models to try, most preferred first.
 * @param {object[]} attempts accumulator the caller reports.
 * @param {number} retries retries per model on a retryable failure.
 * @returns {Promise<object>} the answer.
 * @throws {Error & {code: string, attempts?: object[]}} the last failure.
 */
async function callModels(request, chain, attempts, retries) {
  let lastError;
  for (let index = 0; index < chain.length; index += 1) {
    const model = chain[index];
    const forceNoThinking = request.thinking === false && supportsThinking(model);
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await complete({ ...request, model, forceNoThinking });
      } catch (error) {
        lastError = error;
        if (error?.code === 'CANCELLED' || error?.code === 'AUTH' || error?.code === 'NO_KEY') throw error;
        const more = attempt < retries && isRetryable(error);
        attempts.push({
          model,
          code: error?.code ?? 'ERROR',
          message: error?.message ?? String(error),
          ...(more ? { retryInMs: BACKOFF[Math.min(attempt, BACKOFF.length - 1)] } : {}),
        });
        if (!more) break;
        await pause(BACKOFF[Math.min(attempt, BACKOFF.length - 1)], request.signal);
      }
    }
    const hasNext = index < chain.length - 1;
    if (!hasNext || !shouldFallBack(lastError)) break;
  }
  const error = lastError instanceof Error ? lastError : readError('ERROR', String(lastError));
  error.attempts = attempts;
  throw error;
}

/**
 * Which models may be used, most preferred first.
 * @param {string} primary the requested model.
 * @param {object} settings stored settings.
 * @param {boolean} requireModel refuse a fallback.
 * @returns {string[]} one or two model ids.
 */
function modelChain(primary, settings, requireModel) {
  if (requireModel) return [primary];
  const fallback = settings.fallbackModel !== '' && settings.fallbackModel !== primary ? settings.fallbackModel : '';
  return fallback === '' ? [primary] : [primary, fallback];
}

/**
 * Report whether the answer came from a secondary model.
 * @param {string[]} chain models that were allowed.
 * @param {string} used the model that answered.
 * @param {object[]} attempts what was tried.
 * @returns {{degraded: boolean, fallbackReason?: string}} spreadable members.
 */
function degraded(chain, used, attempts) {
  const primary = chain[0];
  if (used === '' || used === primary || attempts.length === 0) return { degraded: false };
  const first = attempts[0];
  return {
    degraded: true,
    fallbackReason: `${primary} 不可用（${first.code}），改用 ${used}`,
  };
}

/**
 * Turn the loaded image into the report's image entry.
 * @param {object} image a {@link loadImage} result.
 * @returns {object} a lossless description.
 */
function describeImage(image) {
  const entry = { source: image.source };
  if (typeof image.bytes === 'number') entry.bytes = image.bytes;
  if (typeof image.mediaType === 'string') entry.mediaType = image.mediaType;
  if (typeof image.width === 'number') entry.width = image.width;
  if (typeof image.height === 'number') entry.height = image.height;
  if (typeof image.path === 'string') entry.path = image.path;
  if (typeof image.origin === 'string') entry.origin = image.origin;
  return entry;
}

/**
 * The prompt for a mode, with a header for multi-image calls.
 * @param {string} mode describe, ocr or audit.
 * @param {string|undefined} given the caller's own question.
 * @param {number} count how many images.
 * @returns {string} the question.
 */
function resolvePrompt(mode, given, count) {
  const own = typeof given === 'string' && given.trim() !== '' ? given.trim() : '';
  if (mode === 'audit') return own;
  const base = own !== '' ? own : mode === 'ocr' ? DEFAULT_OCR_PROMPT : DEFAULT_PROMPT;
  return count > 1 ? `${comparisonPrefix(count)}\n\n${base}` : base;
}

/**
 * Tell the model how the images relate.
 * @param {number} count how many images.
 * @returns {string} a header line.
 */
function comparisonPrefix(count) {
  return `下面依次给出 ${count} 张图片（第 1 张到第 ${count} 张）。请分别描述，并在结论中明确指出差异与共同的缺陷；不要把它们当成同一张图。`;
}

/**
 * Normalize the caller's path arguments.
 * @param {object} input tool arguments.
 * @returns {string[]} one or more path spellings.
 */
function normalizePaths(input) {
  const out = [];
  if (typeof input.path === 'string' && input.path.trim() !== '') out.push(input.path.trim());
  if (Array.isArray(input.paths)) {
    for (const entry of input.paths) {
      if (typeof entry === 'string' && entry.trim() !== '') out.push(entry.trim());
    }
  }
  return out;
}

/**
 * Accept the mode spelling, or fail with the list of real ones.
 * @param {unknown} value caller input.
 * @returns {'describe'|'ocr'|'audit'} the mode.
 */
function normalizeMode(value) {
  if (value === undefined || value === null || value === '') return 'describe';
  const mode = String(value).trim().toLowerCase();
  if (MODES.includes(mode)) return mode;
  throw readError('BAD_MODE', `不认识的 mode：${value}。可选：${MODES.join(' / ')}。`);
}

/**
 * Keep only known probe ids; default to the four most useful.
 * @param {unknown} value caller input.
 * @returns {string[]} probe ids.
 */
function normalizeProbes(value) {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_PROBES];
  const out = value
    .map((entry) => String(entry).trim().toLowerCase())
    .filter((entry) => PROBES[entry] !== undefined);
  return out.length === 0 ? [...DEFAULT_PROBES] : [...new Set(out)];
}

function clampRetries(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(3, Math.max(0, Math.round(value)));
}

function seeded(value) {
  return Number.isFinite(value) ? Math.round(value) : undefined;
}

function isBase64(value) {
  return typeof value === 'string' && !/^https?:\/\//i.test(value);
}

/**
 * One-paragraph answer for the agent, when the structured fields are too much.
 * @param {object[]} defects findings.
 * @param {{blocker: number, major: number, minor: number}} counts per severity.
 * @param {string[]} probes probes that ran.
 * @returns {string} the summary.
 */
function summarizeAudit(defects, candidates, counts, probes, answered, foundCount) {
  const labels = probes.map((probe) => PROBES[probe]?.label ?? probe).join('、');
  const caveat =
    '这是模型的判断，不是测量结论：免费视觉模型会漏检，也会在提问方式变化时改变答案；' +
    '把每个探测项的 answer 原文读一遍再决定是否采信，重要页面仍应人工过一遍。';
  if (defects.length === 0) {
    if (candidates.length > 0) {
      const list = candidates.map((item) => `${item.element}（${item.type}，${item.votes} 次）`).join('；');
      return `检查了 ${labels}，没有达成多数的问题；但有 ${candidates.length} 处只在少数次里出现，可能是模型偶发的判断：${list}。${caveat}`;
    }
    return `检查了 ${labels}，没有发现可以指出位置的版式问题。${caveat}`;
  }
  const lines = [`检查了 ${labels}，发现 ${defects.length} 处问题（blocker ${counts.blocker}、major ${counts.major}、minor ${counts.minor}）：`];
  for (const defect of defects) {
    const where = Array.isArray(defect.bbox) ? ` @${defect.bbox.join(',')}` : '';
    lines.push(`- [${defect.severity}] ${defect.type}：${defect.element}${where} — ${defect.evidence}`);
  }
  lines.push('', `bbox 为 0-1 归一化 [left, top, width, height]；模型给出的坐标是估计值，用之前请回看原图核对。`);
  if (foundCount > 0 && foundCount < answered) {
    lines.push(`注意：${answered} 个探测项里有 ${foundCount} 个报告了问题，其余没有；这种不一致说明模型对这张图的判断不稳定，结论需要人工复核。`);
  }
  if (candidates.length > 0) {
    lines.push(
      '',
      `${candidates.length} 处只在少数次里出现，未列为确定问题但值得看一眼：` +
        candidates.map((item) => `${item.element}（${item.type}）`).join('；'),
    );
  }
  lines.push(caveat);
  return lines.join('\n');
}

/**
 * Render a reading for the agent and for any plain-text consumer.
 * @param {object} value a successful read.
 * @returns {string} markdown-ish text.
 */
export function renderReading(value) {
  const lines = [value.text];
  const meta = [`模型 ${value.model}`];
  if (value.mode !== undefined && value.mode !== 'describe') meta.push(`模式 ${value.mode}`);
  const first = Array.isArray(value.images) ? value.images[0] : undefined;
  if (first !== undefined) {
    if (typeof first.width === 'number' && typeof first.height === 'number') {
      meta.push(`${first.width}×${first.height}`);
    }
    if (typeof first.bytes === 'number') meta.push(`${(first.bytes / 1024).toFixed(0)} KB`);
    if (Array.isArray(value.images) && value.images.length > 1) meta.push(`${value.images.length} 张图`);
  }
  if (typeof value.elapsedMs === 'number') meta.push(`${(value.elapsedMs / 1000).toFixed(1)} 秒`);
  if (value.degraded === true) meta.push('已降级');
  lines.push('', `— ${meta.join('，')}`);
  if (value.degraded === true && typeof value.fallbackReason === 'string') {
    lines.push(`降级原因：${value.fallbackReason}`);
  }
  if (typeof value.note === 'string' && value.note !== '') lines.push(`注意：${value.note}`);
  if (Array.isArray(value.uncertainty) && value.uncertainty.length > 0) {
    for (const note of value.uncertainty) lines.push(`不确定：${note}`);
  }
  if (Array.isArray(value.attempts) && value.attempts.length > 0) {
    lines.push(`调用记录：${value.attempts.map((a) => `${a.model} → ${a.code}`).join('，')}`);
  }
  return lines.join('\n');
}

/**
 * Whether a model accepts the `thinking` request field.
 * @param {string} model model id.
 * @returns {boolean} true only for the 4.6V family.
 */
export function supportsThinking(model) {
  return /glm-4\.6v|glm-4\.5v/i.test(model);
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
