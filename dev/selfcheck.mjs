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

await check('local file becomes a data URL', async () => {
  const loaded = await image.loadImage(pngPath, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.mediaType, 'image/png');
  assert.ok(loaded.url.startsWith('data:image/png;base64,'));
  assert.equal(loaded.bytes, png.length);
});

await check('file: URL works', async () => {
  const loaded = await image.loadImage(`file://${pngPath}`, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.mediaType, 'image/png');
});

await check('a data: URL passes through', async () => {
  const url = `data:image/png;base64,${png.toString('base64')}`;
  const loaded = await image.loadImage(url, { maxBytes: 1024 * 1024, timeoutMs: 5000 });
  assert.equal(loaded.source, 'data');
  assert.equal(loaded.url, url);
});

await check('a missing file reports NOT_FOUND', async () => {
  await assert.rejects(
    () => image.loadImage(join(home, 'nope.png'), { maxBytes: 1024, timeoutMs: 1000 }),
    (error) => error.code === 'NOT_FOUND',
  );
});

await check('a non-image reports BAD_IMAGE', async () => {
  const text = join(home, 'note.txt');
  await writeFile(text, 'hello');
  await assert.rejects(
    () => image.loadImage(text, { maxBytes: 1024, timeoutMs: 1000 }),
    (error) => error.code === 'BAD_IMAGE',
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

await check('the schema requires only path', async () => {
  const tool = visionTool(ctxNoCredentials, 'x');
  assert.deepEqual(tool.parameters.required, ['path']);
  assert.equal(tool.name, 'x');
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
    const loaded = await image.loadImage(`http://127.0.0.1:${port}/a.png`, { maxBytes: 1e7, timeoutMs: 5000 });
    assert.equal(loaded.source, 'url');
    assert.equal(loaded.mediaType, 'image/png');
    assert.match(loaded.url, /^data:image\/png;base64,/);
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
