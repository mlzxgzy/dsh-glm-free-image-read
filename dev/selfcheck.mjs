/**
 * Offline self-check: no network, no DSH. Exercises the store, the image
 * loaders, the error mapping and the tool's failure paths.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = await mkdtemp(join(tmpdir(), 'glm-vision-'));
process.env.DSH_HOME = home;

const store = await import('../lib/store.js');
const image = await import('../lib/image.js');
const api = await import('../lib/api.js');
const read = await import('../lib/read.js');
const { visionTool } = await import('../lib/tool.js');
const routes = await import('../lib/routes.js');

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
  const masked = credentials.mask('0123456789abcdef0123456789abcdef.AAAAAAAAAAAAAAAA');
  assert.ok(!masked.includes('9f3347'));
  assert.equal(masked, '0123…AAAA');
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

await rm(home, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
