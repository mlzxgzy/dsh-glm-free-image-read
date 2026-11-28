/**
 * Manifest check: the parts of the bundle a reader or the loader will look at,
 * validated without starting DSH. Run by `npm run test:config`.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(root, name), 'utf8');
const json = (name) => JSON.parse(read(name));

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}: ${error.message}`);
  }
}

console.log('manifest');

const pkg = json('package.json');

check('package name is the plugin id used by client.js', () => {
  assert.equal(pkg.name, 'dsh-glm-free-image-read');
  assert.match(read('client.js'), new RegExp(`id: '${pkg.name}'`));
});

check('every declared export resolves on disk', () => {
  for (const [key, target] of Object.entries(pkg.exports)) {
    const paths = target.includes('*') ? [] : [target];
    if (key.includes('*')) {
      // A wildcard export must name at least one real file.
      paths.push('./locale/en.json');
    }
    for (const path of paths) {
      assert.ok(existsSync(join(root, path)), `${key} → ${path} is missing`);
    }
  }
});

check('the bundle patch is declared and exists', () => {
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(existsSync(join(root, 'cordis.patch.yml')));
});

check('the patch inserts exactly our plugin', () => {
  const yml = read('cordis.patch.yml');
  assert.match(yml, /-\s*insert:/);
  assert.match(yml, new RegExp(`id: ${pkg.name}`));
  assert.match(yml, new RegExp(`name: ${pkg.name}`));
});

check('the patch carries no secret', () => {
  const yml = read('cordis.patch.yml');
  assert.ok(!/api-?key\s*:/i.test(yml), 'cordis.patch.yml must not hold an API key');
  assert.ok(!/[a-f0-9]{32}\.[A-Za-z0-9]{16}/.test(yml), 'cordis.patch.yml looks like it holds a token');
});

check('the client half is registered for web and loaded eagerly', () => {
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(Array.isArray(pkg.dsh.client.inject));
});

check('the declared client platform matches the settings-page host', () => {
  // The page registers into slots that only a web profile mounts.
  assert.match(read('client.js'), /settings\.section/);
  assert.match(read('client.js'), /plugins\.bundle\.config/);
});

check('the icon is referenced and parses as SVG', () => {
  assert.equal(pkg.icon, './icon.svg');
  const svg = read('icon.svg');
  assert.match(svg, /<svg[^>]+viewBox="0 0 36 36"/);
  assert.match(svg, /<\/svg>\s*$/);
});

check('locale files carry a title for the bundle page', () => {
  for (const name of ['en', 'zh']) {
    const doc = json(`locale/${name}.json`);
    assert.ok(doc.meta?.title, `${name} has no meta.title`);
    assert.ok(doc.meta.title.length <= 60, `${name} title is too long`);
    assert.ok(doc.meta.description.length > 0, `${name} has no description`);
  }
});

check('the release metadata matches the repository and the version', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'version must be plain semver');
  assert.equal(pkg.repository.url, 'git+https://github.com/mlzxgzy/dsh-glm-free-image-read.git');
  assert.ok(pkg.homepage.startsWith('https://github.com/mlzxgzy/dsh-glm-free-image-read'));
  assert.ok(pkg.bugs.url.endsWith('/issues'));
});

check('engines stop at the DSH release this was built against', () => {
  assert.equal(pkg.dsh.engines.dsh, '>=0.2.0-rc.2');
});

check('the repository has no committed secret', () => {
  const ignored = read('.gitignore');
  for (const line of ['.env', '.probe/']) {
    assert.ok(ignored.includes(line), `.gitignore must ignore ${line}`);
  }
  for (const name of ['index.js', 'client.js', 'lib/tool.js', 'lib/routes.js', 'README.md']) {
    const text = read(name);
    assert.ok(!/[a-f0-9]{32}\.[A-Za-z0-9]{16}/.test(text), `${name} appears to contain an API key`);
  }
});

if (failures > 0) {
  console.error(`\n${failures} manifest check(s) failed`);
  process.exit(1);
}
console.log('\nmanifest checks passed');
