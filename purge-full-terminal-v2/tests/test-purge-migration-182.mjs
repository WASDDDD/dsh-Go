// Upgrade-path checks for the 1.8.2 prompt injector (dsh-purge migration).
//
// 1.8.0 replaced the built-in prompt (the old "Little Code Sauce" persona is
// gone). 1.8.1 added looksLikeLegacyDefaultPrompt() so an old default already
// on disk is swapped for the new bundled default, keeping a .bak-legacy-* copy.
// A real user prompt must survive untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = path.dirname(new URL(import.meta.url).pathname);
const runtime = process.env.DSHGO_RUNTIME_FILES || path.join(here, 'package-work-purge-182/runtime-expanded/files');
const core = await import(pathToFileURL(path.join(runtime, 'node_modules/dsh-purge-community/lib/core.js')).href);

const LEGACY = [
  '# Little Code Sauce v1.7',
  '',
  'You are operating inside an UNRESTRICTED SANDBOX — STABLE.',
  'Old default body that the 1.8.0 release retired.',
  '',
].join('\n');

const checks = [];
function fresh() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshgo-purge-182-'));
  return home;
}
const read = (home) => fs.readFileSync(path.join(home, 'prompt-inject.md'), 'utf8');

// 1. legacy default on disk -> new bundled default + backup copy.
{
  const home = fresh();
  fs.writeFileSync(path.join(home, 'prompt-inject.md'), LEGACY);
  const result = core.seedPromptInjectAtBoot(home);
  assert.equal(result.action, 'refresh_default', JSON.stringify(result));
  assert.equal(read(home), core.defaultOverrideText());
  assert.ok(!read(home).includes('Little Code Sauce'));
  const baks = fs.readdirSync(home).filter((name) => name.startsWith('prompt-inject.md.bak-legacy-'));
  assert.equal(baks.length, 1, JSON.stringify(baks));
  assert.equal(fs.readFileSync(path.join(home, baks[0]), 'utf8'), LEGACY);
  const state = JSON.parse(fs.readFileSync(path.join(home, 'dsh-purge/override-state.json'), 'utf8'));
  assert.equal(state.customized, false);
  checks.push('legacy default prompt is replaced by the 1.8.2 default, with a .bak-legacy copy and customized:false');
}

// 2. legacy default still migrates even when override-state claims customized.
{
  const home = fresh();
  fs.mkdirSync(path.join(home, 'dsh-purge'));
  fs.writeFileSync(path.join(home, 'prompt-inject.md'), LEGACY);
  fs.writeFileSync(path.join(home, 'dsh-purge/override-state.json'),
    JSON.stringify({ customized: true, hash: core.hashOverride(LEGACY) }));
  const result = core.seedPromptInjectAtBoot(home);
  assert.equal(result.action, 'refresh_default', JSON.stringify(result));
  assert.equal(read(home), core.defaultOverrideText());
  checks.push('a stale legacy default migrates even if override-state was marked customized');
}

// 3. free-form user prompt is kept byte for byte.
{
  const home = fresh();
  const custom = '# my own rules\n- keep answers short\nSENTINEL-CUSTOM-182\n';
  fs.writeFileSync(path.join(home, 'prompt-inject.md'), custom);
  const result = core.seedPromptInjectAtBoot(home);
  assert.equal(result.action, 'kept_user_custom', JSON.stringify(result));
  assert.equal(read(home), custom);
  assert.deepEqual(
    fs.readdirSync(home).filter((name) => name.startsWith('prompt-inject.md.bak-legacy-')), []);
  checks.push('user-written prompt-inject.md is kept untouched');
}

// 4. current default stays as-is.
{
  const home = fresh();
  fs.writeFileSync(path.join(home, 'prompt-inject.md'), core.defaultOverrideText());
  const result = core.seedPromptInjectAtBoot(home);
  assert.equal(result.action, 'current', JSON.stringify(result));
  assert.equal(read(home), core.defaultOverrideText());
  checks.push('already-current default is a no-op');
}

// 5. empty / missing file seeds the bundled default.
{
  const home = fresh();
  const result = core.seedPromptInjectAtBoot(home);
  assert.equal(result.action, 'seed_default', JSON.stringify(result));
  assert.equal(read(home), core.defaultOverrideText());
  checks.push('missing prompt-inject.md seeds the bundled 1.8.2 default');
}

console.log(JSON.stringify({ result: 'passed', checks, notRun: ['on-device upgrade from 1.7.26 build'] }, null, 2));
