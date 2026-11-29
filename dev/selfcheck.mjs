/**
 * Offline self-check: no network, no DSH. Exercises the store, the image
 * loaders, the error mapping and the tool's failure paths.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const home = await mkdtemp(join(tmpdir(), 'glm-free-image-read-'));
process.env.DSH_HOME = home;

const store = await import('../lib/store.js');
const image = await import('../lib/image.js');
const api = await import('../lib/api.js');
const read = await import('../lib/read.js');
const { visionTool } = await import('../lib/tool.js');
const routes = await import('../lib/routes.js');
const http = await import('../lib/http.js');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}: ${error.message}`);
  }
}

console.log('store');

await check('defaults when the file is absent', async () => {
  const { settings, exists } = await store.readConfig();
  assert.equal(exists, false);
  assert.equal(settings.baseUrl, store.DEFAULT_BASE_URL);
  assert.equal(settings.model, 'glm-4.6v-flash');
  assert.equal(settings.apiKey, '');
});

await check('write then read round-trips, file is 0600', async () => {
  await store.writeConfig({ model: 'glm-4v-flash', timeoutMs: 9000 });
  const { settings, exists } = await store.readConfig();
  assert.equal(exists, true);
  assert.equal(settings.model, 'glm-4v-flash');
  assert.equal(settings.timeoutMs, 9000);
  const mode = (await stat(store.configPath())).mode & 0o777;
  assert.equal(mode, 0o600, `mode ${mode.toString(8)}`);
});

await check('numbers are clamped and junk is ignored', async () => {
  await store.writeConfig({ timeoutMs: 1, maxImageBytes: 1, toolName: 'BAD NAME' });
  const { settings } = await store.readConfig();
  assert.equal(settings.timeoutMs, 5000);
  assert.equal(settings.maxImageBytes, 64 * 1024);
  assert.equal(settings.toolName, 'glm_read_image');
});

await check('base URL is normalized to a bare base', async () => {
  assert.equal(store.trimUrl('https://open.bigmodel.cn/api/paas/v4/'), 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(
    store.trimUrl('https://open.bigmodel.cn/api/paas/v4/chat/completions'),
    'https://open.bigmodel.cn/api/paas/v4',
  );
  assert.equal(
    store.completionsUrl('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );
});

console.log('image');

// 1x1 PNG.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const pngPath = join(home, 'tiny.png');
await writeFile(pngPath, png);

await check('local file becomes bare base64, with its pixel size', async () => {
  const loaded = await image.loadImage(pngPath, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.mediaType, 'image/png');
  // The endpoint rejects the `data:` spelling on the 4.6V models (error 1214),
  // so the wire form is the bare base64 of the bytes.
  assert.equal(loaded.url, png.toString('base64'));
  assert.equal(loaded.bytes, png.length);
  assert.equal(loaded.width, 1);
  assert.equal(loaded.height, 1);
});

await check('file: URL works', async () => {
  const loaded = await image.loadImage(`file://${pngPath}`, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.mediaType, 'image/png');
});

await check('a data: URL is accepted and re-sent as bare base64', async () => {
  const url = `data:image/png;base64,${png.toString('base64')}`;
  const loaded = await image.loadImage(url, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.source, 'data');
  assert.equal(loaded.url, png.toString('base64'));
  assert.equal(loaded.bytes, png.length);
});

await check('a missing file reports NOT_FOUND', async () => {
  await assert.rejects(
    () => image.loadImage(join(home, 'nope.png'), { maxBytes: 1024, timeoutMs: 1000 }),
    (error) => error.code === 'NOT_FOUND',
  );
});

await check('a non-image reports UNSUPPORTED_FORMAT', async () => {
  const text = join(home, 'note.txt');
  await writeFile(text, 'hello');
  await assert.rejects(
    () => image.loadImage(text, { maxBytes: 1024, timeoutMs: 1000 }),
    (error) => error.code === 'UNSUPPORTED_FORMAT',
  );
});

await check('an oversized file reports TOO_LARGE', async () => {
  await assert.rejects(
    () => image.loadImage(pngPath, { maxBytes: 10, timeoutMs: 1000 }),
    (error) => error.code === 'TOO_LARGE',
  );
});

await check('a stray attachment id reports NOT_FOUND', async () => {
  const id = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(
    () => image.loadImage(id, { maxBytes: 1024, timeoutMs: 1000 }),
    (error) => error.code === 'NOT_FOUND',
  );
});

await check('an attachment object is read by digest', async () => {
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(png).digest('hex');
  const dir = join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, hash), png);
  const loaded = await image.loadImage(`sha256:${hash}`, { maxBytes: 1024 * 1024, timeoutMs: 1000 });
  assert.equal(loaded.source, 'attachment');
  assert.equal(loaded.bytes, png.length);
});

console.log('api');

await check('capacity errors are retryable BUSY', async () => {
  const error = api.fromApiError({ code: '1305', message: '该模型当前访问量过大' }, 429, 'glm-4.6v-flash');
  assert.equal(error.code, 'BUSY');
  assert.equal(api.shouldFallBack(error), true);
});

await check('auth errors are AUTH and not retried', async () => {
  const error = api.fromApiError({ code: '1000', message: '身份验证失败。' }, 401, 'glm-4v-flash');
  assert.equal(error.code, 'AUTH');
  assert.equal(api.shouldFallBack(error), false);
});

await check('quota errors name the free-model requirement', async () => {
  const error = api.fromApiError({ code: '1113', message: '余额不足或无可用资源包,请充值。' }, 200, 'glm-4.6v');
  assert.equal(error.code, 'NO_QUOTA');
  assert.match(error.message, /免费模型/);
});

await check('image parse errors are BAD_IMAGE', async () => {
  assert.equal(api.fromApiError({ code: '1210', message: '图片输入格式/解析错误' }, 200, 'm').code, 'BAD_IMAGE');
});

await check('a 404 names the endpoint', async () => {
  const error = api.fromApiError(undefined, 404, 'm');
  assert.equal(error.code, 'BAD_URL');
  assert.match(error.message, /open\.bigmodel\.cn/);
});

console.log('read');

const ctxNoCredentials = { get: () => undefined };

await check('a missing key fails fast with NO_KEY', async () => {
  await assert.rejects(
    () => read.readImage(ctxNoCredentials, { path: pngPath }),
    (error) => error.code === 'NO_KEY',
  );
});

await check('an env key is picked up', async () => {
  process.env.GLM_API_KEY = 'test.key';
  const credentials = await import('../lib/credentials.js');
  const resolved = await credentials.resolveKey(ctxNoCredentials);
  assert.equal(resolved.source, 'env');
  assert.equal(resolved.key, 'test.key');
  delete process.env.GLM_API_KEY;
});

await check('a credential record beats the environment', async () => {
  process.env.GLM_API_KEY = 'env.key';
  const ctxRecord = {
    get: () => ({
      readRecord: async () => ({ kind: 'api-key', key: 'record.key' }),
    }),
  };
  const credentials = await import('../lib/credentials.js');
  const resolved = await credentials.resolveKey(ctxRecord);
  assert.equal(resolved.source, 'record');
  assert.equal(resolved.key, 'record.key');
  delete process.env.GLM_API_KEY;
});

await check('the mask never reveals the middle', async () => {
  const credentials = await import('../lib/credentials.js');
  const masked = credentials.mask('a'.repeat(32) + '.' + 'b'.repeat(16));
  assert.equal(masked, 'aaaa…bbbb');
  assert.ok(!masked.includes('a'.repeat(8)), 'the middle of the key must not survive');
});

console.log('tool');

await check('an empty path is refused without a request', async () => {
  const tool = visionTool(ctxNoCredentials, 'glm_read_image');
  const value = await tool.execute({ path: '   ' }, {});
  assert.equal(value.ok, false);
  assert.equal(value.code, 'NO_PATH');
});

await check('a failure renders as readable text', async () => {
  const tool = visionTool(ctxNoCredentials, 'glm_read_image');
  const value = await tool.execute({ path: pngPath }, {});
  assert.equal(value.ok, false);
  assert.equal(value.code, 'NO_KEY');
  const blocks = tool.output.render({}, value);
  assert.match(blocks[0].text, /识图失败 NO_KEY/);
});

await check('the schema requires nothing: mode and paths are both optional', async () => {
  const tool = visionTool(ctxNoCredentials, 'x');
  assert.deepEqual(tool.parameters.required, []);
  assert.equal(tool.name, 'x');
  assert.ok(Array.isArray(tool.parameters.properties.mode.enum));
  assert.ok(tool.parameters.properties.paths.type === 'array');
});

await check('the description warns the model off using it by default', async () => {
  const tool = visionTool(ctxNoCredentials, 'x');
  const text = tool.description;
  // The first sentence is the one a model actually reads when scanning tools.
  assert.ok(
    /^DO NOT USE BY DEFAULT/.test(text),
    'the description must open with the do-not-use-by-default warning',
  );
  // And it must say why, or a model will treat the warning as boilerplate.
  assert.match(text, /slow|unreliable/);
  assert.match(text, /explicitly asks/);
});

console.log('routes');

await check('a non-loopback Host is refused', () => {
  assert.equal(routes.isTrustedRequest({ headers: { host: 'example.com' } }), false);
  assert.equal(routes.isTrustedRequest({ headers: { host: '10.0.0.5:44809' } }), false);
});

await check('cross-site and foreign origins are refused', () => {
  assert.equal(routes.isTrustedRequest({ headers: { host: '127.0.0.1:44809', 'sec-fetch-site': 'cross-site' } }), false);
  assert.equal(
    routes.isTrustedRequest({ headers: { host: '127.0.0.1:44809', origin: 'http://evil.test' } }),
    false,
  );
});

await check('a same-origin loopback request is allowed', () => {
  assert.equal(routes.isTrustedRequest({ headers: { host: '127.0.0.1:44809' } }), true);
  assert.equal(
    routes.isTrustedRequest({ headers: { host: '127.0.0.1:44809', origin: 'http://127.0.0.1:44809' } }),
    true,
  );
  assert.equal(routes.isTrustedRequest({ headers: { host: 'localhost:1234' } }), true);
  assert.equal(routes.isTrustedRequest({ headers: { host: '[::1]:1234' } }), true);
});

/**
 * Point the plugin at a local stub endpoint and read a fixture through the real
 * code path, so the value shape under test is the one the tool would return.
 * @param {string} [mode] 'ok' answers with a reading, otherwise NO_KEY.
 * @returns {Promise<object>} the tool's own return value.
 */
async function runToolWithStub(mode = 'ok') {
  if (mode === 'no-key') {
    await store.writeConfig({ apiKey: '' });
    process.env.GLM_API_KEY = '';
  } else {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'glm-4v-flash',
        choices: [{ message: { content: 'GLM' }, finish_reason: 'stop' }],
        usage: { total_tokens: 3 },
      }));
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address();
    try {
      await store.writeConfig({
        apiKey: 'stub-key',
        baseUrl: `http://127.0.0.1:${port}/api/paas/v4`,
        model: 'glm-4.6v-flash',
        fallbackModel: 'glm-4v-flash',
      });
      return await visionTool({ get: () => undefined }, 'glm_read_image').execute(
        { path: join(root, 'dev', 'fixture.png'), prompt: '只回答图中的字母' },
        {},
      );
    } finally {
      server.close();
      await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
    }
  }
  let value;
  try {
    value = await visionTool({ get: () => undefined }, 'glm_read_image').execute(
      { path: join(root, 'dev', 'fixture.png') },
      {},
    );
  } finally {
    delete process.env.GLM_API_KEY;
  }
  return value;
}

/** @returns {Promise<object>} a successful reading built through readImage. */
async function readImageWithStub() {
  const value = await runToolWithStub('ok');
  assert.equal(value.ok, true, 'the stub should answer');
  return value;
}

console.log('tool value');

/**
 * The registry accepts only lossless JSON: no undefined, no non-finite number,
 * no class instance, no cycle. This mirrors that check closely enough to catch
 * an `undefined` own property sneaking into a tool result.
 */
function assertLossless(value, path = 'value') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value) && !Object.is(value, -0), `${path} is not a finite number`);
    return;
  }
  assert.equal(typeof value, 'object', `${path} is ${typeof value}`);
  assert.equal(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype, true, `${path} is not plain`);
  if (Array.isArray(value)) {
    // An array's only non-enumerable own key is its `length`, which the
    // registry counts explicitly (`keys.length === length + 1`).
    for (let index = 0; index < value.length; index += 1) {
      assert.notEqual(value[index], undefined, `${path}[${index}] is a hole`);
      assertLossless(value[index], `${path}[${index}]`);
    }
    return;
  }
  for (const key of Reflect.ownKeys(value)) {
    assert.equal(typeof key, 'string', `${path} has a symbol key`);
    assert.equal(Object.prototype.propertyIsEnumerable.call(value, key), true, `${path}.${String(key)} is not enumerable`);
    assert.notEqual(value[key], undefined, `${path}.${String(key)} is undefined`);
    assertLossless(value[key], `${path}.${String(key)}`);
  }
}

await check('a reading carries no undefined member', async () => {
  const reading = await readImageWithStub();
  assertLossless(reading, 'reading');
});

await check('the tool result survives the lossless check on success', async () => {
  const value = await runToolWithStub('ok');
  assertLossless(value, 'value');
});

await check('the tool result survives the lossless check on failure', async () => {
  const value = await runToolWithStub('no-key');
  assertLossless(value, 'value');
});

console.log('paths');

const paths = await import('../lib/paths.js');

await check('a relative path resolves against the session directory', () => {
  const resolved = paths.resolveImagePath('out/page.png', '/work/session');
  assert.equal(resolved.path, '/work/session/out/page.png');
  assert.equal(resolved.relative, true);
});

await check('dot-dot collapses and the tried list names the absolute path', () => {
  const resolved = paths.resolveImagePath('../a/b.png', '/work/session/deep');
  assert.equal(resolved.path, '/work/session/a/b.png');
  assert.ok(resolved.tried.includes('/work/session/a/b.png'));
});

await check('an absolute path is left alone', () => {
  const resolved = paths.resolveImagePath('/data/x.png', '/work/session');
  assert.equal(resolved.path, '/data/x.png');
  assert.equal(resolved.relative, false);
});

await check('a missing file names the absolute path it tried', async () => {
  await assert.rejects(
    () => image.loadImage('nope/missing.png', { maxBytes: 1024, timeoutMs: 1000, cwd: '/tmp/session' }),
    (error) => error.code === 'NOT_FOUND' && error.message.includes('/tmp/session/nope/missing.png'),
  );
});

await check('a document extension asks for a conversion instead of guessing', async () => {
  await assert.rejects(
    () => image.loadImage('deck.pptx', { maxBytes: 1024, timeoutMs: 1000, cwd: '/tmp/session' }),
    (error) => error.code === 'NEEDS_CONVERSION' && /soffice/.test(error.message),
  );
});

console.log('guard');

const guard = await import('../lib/guard.js');

await check('loopback, metadata and private addresses are refused', async () => {
  for (const url of ['http://127.0.0.1/a.png', 'http://localhost/a.png', 'http://169.254.169.254/x', 'http://10.0.0.5/x', 'http://192.168.1.1/x', 'http://[::1]/x']) {
    const verdict = await guard.checkUrl(url);
    assert.equal(verdict.ok, false, `${url} should be refused`);
    assert.equal(verdict.code, 'SSRF_BLOCKED', `${url} code`);
  }
});

await check('a non-http scheme and a malformed URL are refused as BAD_URL', async () => {
  assert.equal((await guard.checkUrl('ftp://example.com/a.png')).code, 'BAD_URL');
  assert.equal((await guard.checkUrl('not a url')).code, 'BAD_URL');
  assert.equal((await guard.checkUrl('http://user:pw@example.com/a.png')).code, 'BAD_URL');
});

await check('the guard can be opened for a deliberate local read', async () => {
  const verdict = await guard.checkUrl('http://127.0.0.1:8080/a.png', { allowPrivate: true });
  assert.equal(verdict.ok, true);
});

await check('a public address passes', async () => {
  const verdict = await guard.checkUrl('https://93.184.216.34/a.png');
  assert.equal(verdict.ok, true);
});

console.log('inspect');

const inspect = await import('../lib/inspect.js');

await check('PNG size comes from IHDR', () => {
  const size = inspect.imageSize(png);
  assert.deepEqual(size, { width: 1, height: 1 });
});

await check('GIF size comes from the screen descriptor', () => {
  const gif = Buffer.from('474946383961' + 'c8004000' + 'f0' + '00' + '00' + '0000000000', 'hex');
  assert.deepEqual(inspect.imageSize(gif), { width: 200, height: 64 });
});

await check('JPEG size comes from the start-of-frame marker', () => {
  // SOI, APP0 (length 16), then SOF0 with height 480 and width 640.
  const jpeg = Buffer.concat([
    Buffer.from('ffd8', 'hex'),
    Buffer.from('ffe0' + '0010' + '4a46494600010100000100010000', 'hex'),
    Buffer.from('ffc0' + '0011' + '08' + '01e0' + '0280' + '03', 'hex'),
  ]);
  assert.deepEqual(inspect.imageSize(jpeg), { width: 640, height: 480 });
});

await check('an unknown format reports no size instead of throwing', () => {
  assert.equal(inspect.imageSize(Buffer.from('not an image at all, really')), undefined);
  assert.equal(inspect.imageSize(Buffer.alloc(0)), undefined);
});

console.log('probes');

const probes = await import('../lib/probes.js');

await check('a fenced JSON block is extracted even with prose after it', () => {
  const answer = '第一张图有遮挡。\n```json\n{"found":true,"items":[{"element":"标题"}]}\n```\n补充说明：以上。';
  assert.equal(probes.extractJson(answer).found, true);
});

await check('the last block wins when the model repeats itself', () => {
  const answer = '```json\n{"found":true,"items":[{"element":"a"}]}\n```\n修正后：\n```json\n{"found":false,"items":[]}\n```';
  assert.equal(probes.extractJson(answer).found, false);
});

await check('a bare object with trailing prose is still parsed', () => {
  const answer = '{"holds":false,"reason":"证据不支持"} 就这样。';
  assert.equal(probes.extractJson(answer).holds, false);
});

await check('an unparseable answer yields undefined rather than throwing', () => {
  assert.equal(probes.extractJson('我不能回答这个问题。'), undefined);
  assert.equal(probes.extractJson(''), undefined);
});

await check('a bbox is normalized, clamped and kept inside the page', () => {
  assert.deepEqual(probes.clampBox([0.1, 0.2, 0.3, 0.4]), [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(probes.clampBox([10, 20, 30, 40]), [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(probes.clampBox([0.9, 0.9, 0.9, 0.9]), [0.9, 0.9, 0.1, 0.1]);
  assert.deepEqual(probes.clampBox([-1, -1, -1, -1]), [0, 0, 0, 0]);
});

await check('a defect keeps only the members the contract promises', () => {
  const defect = probes.toDefect({ element: 'x'.repeat(300), severity: 'catastrophic', bbox: [0.1, 0.1, 0.2, 0.2], extra: 1 }, 'occlusion');
  assert.equal(defect.type, 'occlusion');
  assert.equal(defect.severity, 'major');
  assert.equal(defect.element.length, 120);
  assert.deepEqual(defect.bbox, [0.1, 0.1, 0.2, 0.2]);
  assert.equal(defect.extra, undefined);
});

await check('every default probe has a question and a schema', () => {
  for (const id of probes.DEFAULT_PROBES) {
    assert.ok(probes.PROBES[id], id);
    assert.ok(probes.probePrompt(id).includes('```json'), id);
  }
});

console.log('cache');

const cache = await import('../lib/cache.js');

await check('a key changes with the prompt, model, mode and probes', () => {
  const base = { prompt: 'q', model: 'm', mode: 'describe', probes: [], counterCheck: false };
  assert.equal(cache.cacheKey([png], base), cache.cacheKey([png], base));
  assert.notEqual(cache.cacheKey([png], base), cache.cacheKey([png], { ...base, prompt: 'other' }));
  assert.notEqual(cache.cacheKey([png], base), cache.cacheKey([png], { ...base, model: 'm2' }));
  assert.notEqual(cache.cacheKey([png], base), cache.cacheKey([png], { ...base, mode: 'audit' }));
  assert.notEqual(cache.cacheKey([png], base), cache.cacheKey([png], { ...base, probes: ['clip'] }));
  assert.notEqual(cache.cacheKey([png], base), cache.cacheKey([png], { ...base, votes: 3 }));
});

await check('put then get returns a copy, and clear empties it', () => {
  cache.clear();
  const key = cache.cacheKey([png], { prompt: 'q', model: 'm' });
  cache.put(key, { text: 'hello', nested: { a: 1 } });
  const hit = cache.get(key);
  assert.equal(hit.text, 'hello');
  hit.nested.a = 2;
  assert.equal(cache.get(key).nested.a, 1, 'the stored value must not be shared');
  assert.equal(cache.size(), 1);
  cache.clear();
  assert.equal(cache.get(key), undefined);
});

console.log('read behaviours');

/**
 * A stub endpoint that answers a JSON envelope whose content is chosen by the
 * prompt, and that can refuse a model by code.
 * @param {{refuseBusy?: string[], contentFor?: (prompt: string, model: string) => string}} plan stub behaviour.
 * @returns {Promise<{url: string, calls: object[], close: () => void}>} the stub.
 */
async function stubEndpoint(plan) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const model = parsed.model;
      const text = parsed.messages[parsed.messages.length - 1].content.filter((p) => p.type === 'text')[0]?.text ?? '';
      calls.push({ model, prompt: text, body: parsed });
      if (Array.isArray(plan.refuseBusy) && plan.refuseBusy.includes(model)) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: '1305', message: '该模型当前访问量过大' } }));
        return;
      }
      const content = plan.contentFor === undefined ? 'OK' : plan.contentFor(text, model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'req-1', model, choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 1 } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/api/paas/v4`, calls, close: () => server.close() };
}

await check('audit merges probe findings and keeps only real bboxes', async () => {
  const stub = await stubEndpoint({
    contentFor: (prompt) =>
      prompt.includes('几何关系')
        ? '有。\n```json\n{"found":true,"items":[{"element":"标题","bbox":[0.1,0.1,0.5,0.2],"severity":"major","evidence":"箭头压住标题"}]}\n```'
        : '没有。\n```json\n{"found":false,"items":[]}\n```',
  });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      mode: 'audit',
      probes: ['occlusion', 'clip'],
      cache: false,
    });
    assert.equal(value.mode, 'audit');
    assert.equal(value.defects.length, 1);
    assert.equal(value.defects[0].type, 'occlusion');
    assert.deepEqual(value.defects[0].bbox, [0.1, 0.1, 0.5, 0.2]);
    assert.deepEqual(value.severityCounts, { blocker: 0, major: 1, minor: 0 });
    assert.equal(value.probes.length, 2);
    assert.equal('score' in value, false, 'no numeric score is reported');
    assert.equal(stub.calls.length, 2, 'one request per probe');
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '', fallbackModel: 'glm-4v-flash' });
  }
});

await check('the counter-check drops a finding the model retracts', async () => {
  const stub = await stubEndpoint({
    contentFor: (prompt) => {
      if (prompt.includes('不要附和')) return '不成立。\n```json\n{"holds":false,"reason":"看不到遮挡"}\n```';
      return '有。\n```json\n{"found":true,"items":[{"element":"标题","bbox":[0,0,1,1],"severity":"major","evidence":"x"}]}\n```';
    },
  });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      mode: 'audit',
      probes: ['occlusion'],
      counterCheck: true,
      cache: false,
    });
    assert.equal(value.defects.length, 0, 'the retracted finding must be dropped');
    assert.ok(value.uncertainty.some((note) => note.includes('反问后不成立')));
    assert.equal(stub.calls.length, 2);
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '', fallbackModel: 'glm-4v-flash' });
  }
});

await check('a busy primary falls back and the reading says it is degraded', async () => {
  const stub = await stubEndpoint({ refuseBusy: ['glm-4.6v-flash'] });
  try {
    await store.writeConfig({
      apiKey: 'k',
      baseUrl: stub.url,
      model: 'glm-4.6v-flash',
      fallbackModel: 'glm-4v-flash',
      retries: 0,
    });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      cache: false,
    });
    assert.equal(value.degraded, true);
    assert.equal(value.model, 'glm-4v-flash');
    assert.match(value.fallbackReason, /1305|BUSY/);
    assert.equal(value.attempts.length, 1);
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '', model: 'glm-4.6v-flash', retries: 2 });
  }
});

await check('retries back off on the same model before any fallback', async () => {
  let refusals = 2;
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      calls.push(JSON.parse(body).model);
      if (refusals > 0) {
        refusals -= 1;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: '1305', message: 'busy' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'glm-4.6v-flash', choices: [{ message: { content: 'eventually' } }] }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    await store.writeConfig({
      apiKey: 'k',
      baseUrl: `http://127.0.0.1:${port}/api/paas/v4`,
      model: 'glm-4.6v-flash',
      fallbackModel: 'glm-4v-flash',
    });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      retries: 3,
      cache: false,
    });
    assert.equal(value.text, 'eventually');
    assert.equal(value.degraded, false, 'the primary recovered, so this is not a fallback');
    assert.equal(calls.length, 3, 'two refusals then the answer');
    assert.equal(value.attempts.length, 2);
    assert.ok(value.attempts.every((entry) => entry.model === 'glm-4.6v-flash'));
  } finally {
    await new Promise((done) => {
      server.close(done);
    });
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('requireModel refuses to fall back', async () => {
  const stub = await stubEndpoint({ refuseBusy: ['glm-4.6v-flash'] });
  try {
    await store.writeConfig({
      apiKey: 'k',
      baseUrl: stub.url,
      model: 'glm-4.6v-flash',
      fallbackModel: 'glm-4v-flash',
      retries: 0,
    });
    await assert.rejects(
      () => read.readImage({ get: () => undefined }, {
        path: join(root, 'dev', 'fixture.png'),
        requireModel: true,
        cache: false,
      }),
      (error) => error.code === 'BUSY' && Array.isArray(error.attempts) && error.attempts.length === 1,
    );
    assert.equal(stub.calls.length, 1, 'no second model was tried');
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('the same reading twice is served from the cache', async () => {
  cache.clear();
  const stub = await stubEndpoint({ contentFor: () => 'GLM' });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '', cache: true });
    const first = await read.readImage({ get: () => undefined }, { path: join(root, 'dev', 'fixture.png') });
    const second = await read.readImage({ get: () => undefined }, { path: join(root, 'dev', 'fixture.png') });
    assert.equal(first.cacheHit, undefined);
    assert.equal(second.cacheHit, true);
    assert.equal(second.text, 'GLM');
    assert.equal(stub.calls.length, 1, 'the second call must not reach the endpoint');
  } finally {
    cache.clear();
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '', cache: true });
  }
});

await check('two images go out in one request, in the given order', async () => {
  const stub = await stubEndpoint({ contentFor: () => '两张图' });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      paths: [join(root, 'dev', 'fixture.png'), join(root, 'dev', 'fixture.png')],
      cache: false,
    });
    assert.equal(value.images.length, 2);
    const parts = stub.calls[0].body.messages[0].content;
    assert.equal(parts.filter((p) => p.type === 'image_url').length, 2);
    assert.match(parts[parts.length - 1].text, /2 张图片/);
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('a batch reads every image and survives one failure', async () => {
  const stub = await stubEndpoint({ contentFor: () => 'GLM' });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImages({ get: () => undefined }, {
      paths: [join(root, 'dev', 'fixture.png'), join(root, 'dev', 'missing.png')],
      concurrency: 2,
    });
    assert.equal(value.ok, 1);
    assert.equal(value.failed, 1);
    assert.equal(value.results[0].ok, true);
    assert.equal(value.results[1].ok, false);
    assert.equal(value.results[1].code, 'NOT_FOUND');
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('an unknown mode is a BAD_MODE, before any request', async () => {
  await assert.rejects(
    () => read.readImage({ get: () => undefined }, { path: join(root, 'dev', 'fixture.png'), mode: 'vibes' }),
    (error) => error.code === 'BAD_MODE',
  );
});

await check('ocr mode asks for a transcription, not a description', async () => {
  const stub = await stubEndpoint({ contentFor: () => 'GLM' });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      mode: 'ocr',
      cache: false,
    });
    assert.equal(value.mode, 'ocr');
    assert.match(value.prompt, /转录/);
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('majority voting keeps a finding that survives two of three runs', async () => {
  let run = 0;
  const stub = await stubEndpoint({
    contentFor: () => {
      run += 1;
      // Answers "found" on runs 1 and 2, "none" on run 3 — the same finding
      // twice, reworded the second time.
      if (run === 3) return '没有。\n```json\n{"found":false,"items":[]}\n```';
      const element = run === 1 ? '标题卡片' : '标题 卡片';
      return `有。\n\`\`\`json\n{"found":true,"items":[{"element":"${element}","bbox":[0.1,0.1,0.2,0.2],"severity":"major","evidence":"x"}]}\n\`\`\``;
    },
  });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      mode: 'audit',
      probes: ['occlusion'],
      votes: 3,
      cache: false,
    });
    assert.equal(stub.calls.length, 3, 'three runs');
    assert.equal(value.defects.length, 1, 'the reworded finding must merge, not duplicate');
    assert.equal(value.probes[0].votes, 3);
    assert.equal(value.probes[0].foundVotes, 2);
    assert.ok(value.agreement > 0.6 && value.agreement < 1, `agreement ${value.agreement}`);
    assert.equal(value.unstable, true, 'a probe that flip-flopped makes the audit unstable');
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('a finding reported once in three runs is dropped', async () => {
  let run = 0;
  const stub = await stubEndpoint({
    contentFor: () => {
      run += 1;
      if (run === 1) return '有\n```json\n{"found":true,"items":[{"element":"标题卡片","severity":"major","evidence":"x"}]}\n```';
      return '没有\n```json\n{"found":false,"items":[]}\n```';
    },
  });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await read.readImage({ get: () => undefined }, {
      path: join(root, 'dev', 'fixture.png'),
      mode: 'audit',
      probes: ['occlusion'],
      votes: 3,
      cache: false,
    });
    assert.equal(value.defects.length, 0);
    assert.ok(value.uncertainty.some((note) => note.includes('未达多数')));
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

console.log('output schema');

/**
 * A small validator for the JSON Schema subset this plugin declares, so a
 * declared type can be checked against the value the tool really returns. This
 * exists because a `score: {type:'number'}` declaration with a `null` value
 * silently broke every audit call: the registry rejected the whole output and
 * the model saw "returned invalid output" instead of any findings.
 * @param {object} schema the declared output schema.
 * @param {unknown} value the canonical value.
 * @param {string} [path] member path, for the message.
 * @returns {string[]} problems, empty when the value fits.
 */
function validate(schema, value, path = 'value') {
  const problems = [];
  const types = Array.isArray(schema?.type) ? schema.type : schema?.type === undefined ? [] : [schema.type];
  const matches = (type) => {
    if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    if (type === 'array') return Array.isArray(value);
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (type === 'string') return typeof value === 'string';
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'null') return value === null;
    return true;
  };
  if (types.length > 0 && !types.some(matches)) {
    problems.push(`${path} must be ${types.join('|')}, got ${value === null ? 'null' : typeof value}`);
    return problems;
  }
  if (Array.isArray(schema?.enum) && !schema.enum.includes(value)) {
    problems.push(`${path} is not one of ${schema.enum.join('/')}`);
  }
  if (Array.isArray(value) && schema?.items !== undefined) {
    value.forEach((entry, index) => problems.push(...validate(schema.items, entry, `${path}[${index}]`)));
    return problems;
  }
  if (value !== null && typeof value === 'object' && schema?.properties !== undefined) {
    for (const [key, member] of Object.entries(schema.properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) problems.push(...validate(member, value[key], `${path}.${key}`));
    }
  }
  return problems;
}

await check('the audit result fits its own declared output schema', async () => {
  const stub = await stubEndpoint({
    contentFor: (prompt) =>
      prompt.includes('几何关系')
        ? '有\n```json\n{"found":true,"items":[{"element":"卡片","bbox":[0.1,0.1,0.2,0.2],"severity":"major","evidence":"x"}]}\n```'
        : '没有\n```json\n{"found":false,"items":[]}\n```',
  });
  try {
    await store.writeConfig({ apiKey: 'k', baseUrl: stub.url, model: 'glm-4v-flash', fallbackModel: '' });
    const value = await visionTool({ get: () => undefined }, 'glm_read_image').execute(
      { path: join(root, 'dev', 'fixture.png'), mode: 'audit', probes: ['occlusion'], cache: false },
      {},
    );
    const problems = validate(visionTool({ get: () => undefined }, 'x').output.schema, value);
    assert.deepEqual(problems, []);
    assert.equal('score' in value, false);
  } finally {
    stub.close();
    await store.writeConfig({ baseUrl: store.DEFAULT_BASE_URL, apiKey: '' });
  }
});

await check('the describe result fits its own declared output schema', async () => {
  const value = await runToolWithStub('ok');
  assert.deepEqual(validate(visionTool({ get: () => undefined }, 'x').output.schema, value), []);
});

await check('the failure result fits its own declared output schema', async () => {
  const value = await runToolWithStub('no-key');
  assert.deepEqual(validate(visionTool({ get: () => undefined }, 'x').output.schema, value), []);
});

console.log('http');

await check('postJson sends a body and reads the answer', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, length: body.length, auth: req.headers.authorization }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    const answer = await http.postJson(`http://127.0.0.1:${port}/v1/x`, {
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: '{"a":1}',
      timeoutMs: 5000,
    });
    assert.equal(answer.status, 200);
    const parsed = JSON.parse(answer.text);
    assert.equal(parsed.method, 'POST');
    assert.equal(parsed.length, 7);
    assert.equal(parsed.auth, 'Bearer test');
  } finally {
    server.close();
  }
});

await check('postJson surfaces an HTTP status without throwing', async () => {
  const server = createServer((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end('{"error":{"code":"1305","message":"busy"}}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    const answer = await http.postJson(`http://127.0.0.1:${port}/v1/x`, {
      headers: {},
      body: '{}',
      timeoutMs: 5000,
    });
    assert.equal(answer.status, 429);
    assert.match(answer.text, /1305/);
  } finally {
    server.close();
  }
});

await check('postJson times out instead of hanging', async () => {
  const server = createServer(() => {
    // Never answer.
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    let caught;
    try {
      await http.postJson(`http://127.0.0.1:${port}/v1/x`, { headers: {}, body: '{}', timeoutMs: 150 });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.timedOut, true);
  } finally {
    server.close();
  }
});

await check('getBytes downloads and reports the content type', async () => {
  const png = await readFile(join(root, 'dev', 'fixture.png'));
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
    res.end(png);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    const answer = await http.getBytes(`http://127.0.0.1:${port}/a.png`, { maxBytes: 1e7, timeoutMs: 5000 });
    assert.equal(answer.bytes.length, png.length);
    assert.equal(answer.bytes.toString('hex', 0, 4), '89504e47');
    assert.match(answer.contentType, /image\/png/);
  } finally {
    server.close();
  }
});

await check('getBytes follows one redirect and stops a loop', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/a') {
      res.writeHead(302, { location: '/b' });
      res.end();
      return;
    }
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/gif' });
    res.end('GIF89a');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    const answer = await http.getBytes(`http://127.0.0.1:${port}/a`, { maxBytes: 1e7, timeoutMs: 5000 });
    assert.equal(answer.bytes.toString(), 'GIF89a');
    let caught;
    try {
      await http.getBytes(`http://127.0.0.1:${port}/loop`, { maxBytes: 1e7, timeoutMs: 5000, redirects: 2 });
    } catch (error) {
      caught = error;
    }
    assert.match(caught?.message ?? '', /重定向/);
  } finally {
    server.close();
  }
});

await check('getBytes refuses a payload over the cap', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.alloc(4096, 1));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    let caught;
    try {
      await http.getBytes(`http://127.0.0.1:${port}/big.png`, { maxBytes: 1024, timeoutMs: 5000 });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.tooLarge !== undefined, true);
  } finally {
    server.close();
  }
});

await check('a local http URL is downloaded, not handed to the endpoint', async () => {
  const png = await readFile(join(root, 'dev', 'fixture.png'));
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(png);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    // A loopback URL is refused unless the setting says otherwise, so the
    // "download rather than hand the URL to the endpoint" path is exercised
    // with the guard explicitly opened.
    const loaded = await image.loadImage(`http://127.0.0.1:${port}/a.png`, {
      maxBytes: 1e7,
      timeoutMs: 5000,
      allowPrivateUrls: true,
    });
    assert.equal(loaded.source, 'url');
    assert.equal(loaded.mediaType, 'image/png');
    assert.equal(loaded.url, png.toString('base64'));
    assert.equal(loaded.bytes, png.length);
  } finally {
    server.close();
  }
});

await rm(home, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
