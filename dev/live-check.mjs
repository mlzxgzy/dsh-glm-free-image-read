/**
 * Live check against the real endpoint. Needs GLM_VISION_API_KEY (or
 * GLM_API_KEY / ZHIPU_API_KEY) in the environment; it is never written to disk.
 *
 * Usage:
 *   GLM_VISION_API_KEY=… node dev/live-check.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const key = process.env.GLM_VISION_API_KEY || process.env.GLM_API_KEY || process.env.ZHIPU_API_KEY;
if (!key) {
  console.error('no API key: set GLM_VISION_API_KEY (or GLM_API_KEY / ZHIPU_API_KEY)');
  process.exit(2);
}

const home = await mkdtemp(join(tmpdir(), 'glm-free-image-read-live-'));
process.env.DSH_HOME = home;
delete process.env.GLM_API_KEY;
delete process.env.ZHIPU_API_KEY;
delete process.env.ZHIPUAI_API_KEY;
delete process.env.BIGMODEL_API_KEY;

const store = await import('../lib/store.js');
const read = await import('../lib/read.js');

await store.writeConfig({ apiKey: key, model: process.env.GLM_VISION_MODEL || 'glm-4.6v-flash' });

// A tiny PNG generated here, so the check never depends on a remote file.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAACGElEQVR42u3cP0vDUBSH4RNNq62gIojaaqFWsIIfQKWju5tgu4hrK+h3cBLBwclNBCl0k4K7WBV0sJMiKAgiiKD4r2mNMXFIERHbxYi2eX9TEk6GPJx7IdzcKGfRqJDKaYAAIIAAAggggAACiAAEEEAAAQQQQAARgAByKupPbo6cnNTKc54PDdFBDDGA6m0OcmSQ/14cmSLpIIAAAggggAACCCACEEAAAQQQQAABRAACqAaBWicnezOZYDrds7qqdnfbF8MHB1/K+vP5ruXlj9OuxcX+fL7+gXxjYy3j41fx+NXUVPHwsHNhoVKlpevecFgaG0VEFEUNhSxdr3+g9pmZu5UVyzBE5DGdtkqlMsF3eTk+bh4eFpGmaFQ/PXXFEPMODHw8qlkoXKdS8vZWqVjL5XyxmIj4YjEtl3MFkKKWF+Dap6cD6+uhra0qxdrurn90VET8IyPF/X1XAL1eXHgHB0Xkfm3tOplUA4EqxebDg2VZ9kRuPj+7Augxk+mYnbX7qC2RsEyzen1xZ6djfl7b25O6WXqunqds1hOJ9G1uGjc3T9msGEZ56Hk8wY0N+7h0dHS7tGQfF7a3++bmLicm/hxI+cme1c+L3/98bZ7vg3jVAAgggAACiAAEEEAAAQQQQAARgAACCCCAxDUb6mpogy8dBBBA/ycKP7ulgwACCCCAAAIIIAIQQAABBBBAAAFEAALIqbwDsuOK9uSRo+UAAAAASUVORK5CYII=',
  'base64',
);
const file = join(home, 'sample.png');
writeFileSync(file, png);

const failures = [];
async function attempt(name, input, expect) {
  try {
    const value = await read.readImage({ get: () => undefined }, input);
    console.log(`  ok   ${name} → ${value.model}: ${value.text.slice(0, 80)}`);
    if (expect) expect(value);
  } catch (error) {
    if (error.code === 'BUSY') {
      console.log(`  busy ${name}: ${error.message}`);
      return;
    }
    failures.push(name);
    console.log(`  FAIL ${name}: ${error.code ?? ''} ${error.message}`);
  }
}

console.log(`endpoint ${store.DEFAULT_BASE_URL}`);
await attempt('glm-4.6v-flash', { path: file, prompt: '这张图片里的字母是什么？只回答字母。' });
await attempt('glm-4v-flash', { path: file, model: 'glm-4v-flash', prompt: '这张图片里的字母是什么？只回答字母。' });
await attempt('fallback chain', { path: file, prompt: '图中主色是什么？' });
await attempt('ocr mode', { path: file, mode: 'ocr' });

// A real page, when one is on hand: the audit path is the one with the most
// moving parts (probes, JSON extraction, bbox normalization).
const sample = process.env.GLM_VISION_AUDIT_IMAGE;
if (sample !== undefined && sample !== '') {
  try {
    const value = await readImageAudit(sample);
    console.log(`  ok   audit → ${value.defects.length} finding(s), probes ${value.probes.map((p) => p.probe).join(',')}`);
    for (const defect of value.defects.slice(0, 3)) {
      console.log(`        [${defect.severity}] ${defect.type}: ${defect.element} @ ${JSON.stringify(defect.bbox ?? null)}`);
    }
  } catch (error) {
    if (error.code === 'BUSY') console.log(`  busy audit: ${error.message}`);
    else {
      failures.push('audit');
      console.log(`  FAIL audit: ${error.code ?? ''} ${error.message}`);
    }
  }
}

/**
 * Run the audit mode against one local page.
 * @param {string} path image path.
 * @returns {Promise<object>} the report.
 */
async function readImageAudit(path) {
  return read.readImage({ get: () => undefined }, { path, mode: 'audit', probes: ['occlusion', 'clip'], cache: false });
}

await rm(home, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} live check(s) failed`);
  process.exit(1);
}
console.log('\nlive checks done');
