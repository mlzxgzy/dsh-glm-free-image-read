/**
 * Prompt templates and the JSON extraction they rely on.
 *
 * Why every prompt ends in "回答后只输出一个 JSON 代码块": the endpoint's
 * `response_format: {type:'json_object'}` is accepted and does force valid JSON,
 * but a free vision model then fills the object with what it can guess from the
 * schema — asked for `{"defects":[]}` it answers "no defects" almost every time,
 * including on pages that visibly have them. Letting the model reason in prose
 * first and serialize afterwards is what makes the answer follow the pixels.
 *
 * Every template is also written to resist suggestion: it names the evidence it
 * wants, forbids agreeing with a claim made in the question, and prefers "没有"
 * to an invented defect.
 */

/** Instruction appended to every template: answer in prose, then one JSON block. */
const JSON_TAIL = `先作答，然后把结论写成唯一的 JSON 代码块：
\`\`\`json
`;

/**
 * One audit probe: a single defect class, asked as its own question.
 *
 * Splitting the classes is deliberate. A free model asked about five defect
 * kinds at once answers "没有" to all five; asked one at a time it is markedly
 * better. Each probe is therefore one request, and the caller pays for it.
 */
export const PROBES = {
  occlusion: {
    label: '遮挡',
    question:
      '看图里的图形（箭头、色块、图标）与文字块/卡片的几何关系：逐个说明每个图形比它旁边的卡片更宽还是更窄、' +
      '它压在卡片的哪个部位（左边缘、中间、上沿…）、被压住的卡片文字还能不能完整读出。' +
      '如果某个图形的覆盖面积占卡片的一半以上，明确说出来。',
    schema: '{"found": true|false, "items": [{"element": "被压住的字块或卡片（20字以内）", "coverage": "被盖住的大致比例", "occluded_by": "盖住它的图形", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "图中看到的证据"}]}',
  },
  clip: {
    label: '裁切',
    question:
      '先完整读出页面最底部那一行内容。然后判断：那一行是否完整显示，还是被页面下边缘切掉了一部分？' +
      '用同样的方法检查最右侧和最上方的内容。被切掉的部分，说明缺了什么。',
    schema: '{"found": true|false, "items": [{"element": "被裁掉的元素（20字以内）", "edge": "top|bottom|left|right", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "图中看到的证据，含缺失的内容"}]}',
  },
  overlap: {
    label: '重叠',
    question:
      '逐个检查图中的内容块（一段文字、一张卡片、一个表格、一个图形），说明它是否与别的元素占据同一块位置、' +
      '造成其中一方的内容读不出来。正常的留白与贴边对齐不算重叠。最后列出确实互相压住的元素对。',
    schema: '{"found": true|false, "items": [{"element": "两个重叠的元素", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "图中看到的证据"}]}',
  },
  contrast: {
    label: '对比度',
    question:
      '是否有文字与它的背景颜色太接近，在投影时会看不清？请指出具体的文字块及其背景颜色。',
    schema: '{"found": true|false, "items": [{"element": "文字块（20字以内）", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "文字与背景的颜色"}]}',
  },
  tiny_text: {
    label: '字号',
    question:
      '是否有字号明显偏小、在大屏投影时看不清的文字？只需指出明显小于正文的文字块。',
    schema: '{"found": true|false, "items": [{"element": "文字块（20字以内）", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "为什么判断偏小"}]}',
  },
  decoration: {
    label: '装饰比例',
    question:
      '作为装饰或指示用的图形（箭头、图标、色块）逐个列出，分别估算它们占页面面积的比例，' +
      '并说明它们与正文内容的面积关系：是点缀，还是压过了正文、成为页面视觉主体？',
    schema: '{"found": true|false, "items": [{"element": "装饰图形", "bbox": [x,y,w,h], "severity": "blocker|major|minor", "evidence": "它占据的大致比例"}]}',
  },
};

/** Every probe id, in the order the settings page lists them. */
export const PROBE_IDS = Object.keys(PROBES);

/** Probes run by `audit` when the caller names none. */
export const DEFAULT_PROBES = ['occlusion', 'clip', 'overlap', 'decoration'];

/**
 * The counter-check: after a probe found something, ask for the opposite.
 *
 * A free model agrees with a confident question, so a "yes" alone is weak
 * evidence. Asking it to argue the other side and comparing the two answers is
 * what separates a real defect from a flattering guess.
 */
export function counterQuestion(probeLabel, finding) {
  return (
    `有人看了这张图后提出：「${finding}」（属于${probeLabel}问题）。\n` +
    '不要附和，也不要否定。请回到图片本身，找出支持或反驳这个说法的具体像素证据。' +
    '如果证据不支持这个说法，就必须说"不成立"。\n' +
    JSON_TAIL +
    '{"holds": true|false, "reason": "支持或反驳的证据"}\n```'
  );
}

/**
 * Build one probe instruction.
 * @param {string} probeId key of {@link PROBES}.
 * @returns {string} the full question text.
 */
export function probePrompt(probeId) {
  const probe = PROBES[probeId];
  return `${probe.question}\n\n${JSON_TAIL}${probe.schema}\n\`\`\`\nbbox 为 0-1 归一化坐标 [left, top, width, height]；没有发现问题就给 found:false 和空数组。`;
}

/**
 * Pull the last JSON code block (or the last bare object) out of an answer.
 *
 * The model sometimes opens with prose and sometimes wraps the block twice, so
 * the last balanced `{…}` that parses wins: that is the conclusion.
 *
 * @param {string} text the model's answer.
 * @returns {object|undefined} the parsed value, or undefined.
 */
export function extractJson(text) {
  if (typeof text !== 'string') return undefined;
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim());
  for (const block of blocks.reverse()) {
    const parsed = tryParse(block);
    if (parsed !== undefined) return parsed;
  }
  const candidates = balancedObjects(text);
  for (const candidate of candidates.reverse()) {
    const parsed = tryParse(candidate);
    if (parsed !== undefined) return parsed;
  }
  return tryParse(text.trim());
}

function tryParse(candidate) {
  try {
    const value = JSON.parse(candidate);
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every balanced top-level `{…}` in a string, ignoring braces inside strings.
 * @param {string} text the answer.
 * @returns {string[]} candidate object literals.
 */
function balancedObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          out.push(text.slice(start, index + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

/**
 * Coerce one `items` entry into the flat defect shape this tool reports.
 * @param {object} item one model-reported item.
 * @param {string} probeId the defect class.
 * @returns {object} a normalized defect.
 */
export function toDefect(item, probeId) {
  const bbox = Array.isArray(item?.bbox) && item.bbox.length === 4 ? item.bbox.map(Number) : undefined;
  const normalized = bbox !== undefined && bbox.every((value) => Number.isFinite(value)) ? bbox : undefined;
  const defect = {
    type: probeId,
    element: String(item?.element ?? item?.occluded_by ?? '未命名元素').slice(0, 120),
    severity: ['blocker', 'major', 'minor'].includes(item?.severity) ? item.severity : 'major',
    evidence: String(item?.evidence ?? '').slice(0, 300),
  };
  if (normalized !== undefined) {
    defect.bbox = clampBox(normalized);
  }
  if (typeof item?.edge === 'string') defect.edge = item.edge;
  return defect;
}

/**
 * Keep a box on the page and positive, tolerating the 0–100 spellings some
 * answers use instead of 0–1.
 * @param {number[]} box reported [left, top, width, height].
 * @returns {number[]} a 0–1 box.
 */
export function clampBox(box) {
  const scale = box.some((value) => value > 1.5) ? 100 : 1;
  const left = clamp01(box[0] / scale);
  const top = clamp01(box[1] / scale);
  const width = clamp01(box[2] / scale);
  const height = clamp01(box[3] / scale);
  return [round3(left), round3(top), round3(Math.min(width, 1 - left)), round3(Math.min(height, 1 - top))];
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}
