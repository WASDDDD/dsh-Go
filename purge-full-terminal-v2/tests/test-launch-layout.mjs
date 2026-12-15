// Reproduces the device layout that broke v5:
//   <tree>/runtime/ios/purge/preload.mjs        (shim)
//   <tree>/node_modules/dsh-purge-community/... (plugin payload)
// and asserts the shim finds <tree> without any DSH_PURGE_* environment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = path.dirname(new URL(import.meta.url).pathname);
const staging = process.env.DSHGO_RUNTIME_FILES || path.join(here, 'package-work-purge-182/runtime-expanded/files');
const shim = fs.readFileSync(path.join(here, 'community-full-launch/preload.mjs'), 'utf8');

function makeTree({ withPackage }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshgo-layout-'));
  const purge = path.join(root, 'runtime/ios/purge');
  fs.mkdirSync(purge, { recursive: true });
  fs.writeFileSync(path.join(purge, 'preload.mjs'), shim);
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(staging, 'node_modules/@deepseek-ai'), path.join(root, 'node_modules/@deepseek-ai'), 'dir');
  if (withPackage) {
    const pkg = path.join(root, 'node_modules/dsh-purge-community');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'cordis.patch.yml'), '[]\n');
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-purge-community', version: '1.7.26', type: 'module', main: './index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
    fs.writeFileSync(path.join(pkg, 'index.mjs'), 'export const name = "dsh-purge-community";\n');
  }
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const patch = path.join(home, 'ios-host.patch.json');
  fs.writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'phone', name: 'phone' }, { id: 'dsh-go-ios-armor', name: 'old' }, { id: 'dsh-purge-community', name: 'new' }] }]));
  return { root, home, patch, shimURL: pathToFileURL(path.join(purge, 'preload.mjs')).href };
}

const env = {};
const good = makeTree({ withPackage: true });
const shimModule = await import(good.shimURL);
assert.equal(shimModule.resolveRuntime(env), good.root, 'ancestor search must find <tree>');
const result = await shimModule.installLaunchPatch(['node', 'bin.js', 'web', '--profile', 'web', '--patch', good.patch], env);
assert.equal(result.installed, true, JSON.stringify(result));
const manifest = JSON.parse(fs.readFileSync(path.join(good.home, 'profiles/web/package.json'), 'utf8'));
assert.equal(manifest.dependencies['dsh-purge-community'], 'link:' + path.join(good.root, 'node_modules/dsh-purge-community'));
assert.ok(manifest.dsh.profile.bundles.includes('dsh-purge-community'), manifest.dsh.profile.bundles.join(','));
assert.deepEqual(JSON.parse(fs.readFileSync(good.patch, 'utf8')), [{ insert: [{ id: 'phone', name: 'phone' }] }]);
assert.ok(fs.existsSync(path.join(good.home, 'profiles/web/.dsh-purge-before-v5/package.json')));

const bad = makeTree({ withPackage: false });
const missing = await import(bad.shimURL);
const skipped = await missing.installLaunchPatch(['node', 'bin.js', 'web', '--patch', bad.patch], env);
assert.equal(skipped.installed, false);
assert.equal(skipped.reason, 'package-missing');
assert.ok(!fs.existsSync(path.join(bad.home, 'profiles/web/package.json')), 'must not touch the profile when the payload is absent');

console.log(JSON.stringify({
  result: 'passed',
  checks: [
    'shim at <tree>/runtime/ios/purge resolves <tree> via ancestor search (device layout)',
    'launch migration links the bundle, removes legacy/own CLI inserts, keeps the phone insert and writes the backup',
    'missing payload returns package-missing instead of throwing, and leaves the profile untouched',
  ],
}, null, 2));
