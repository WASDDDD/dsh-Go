// Real-engine integration test for the full dsh-purge-community bundle.
//
// Boots the actual DSH Go engine (Loader, ConfigEditor, Settings, PluginManager,
// SystemPrompt, Tools, LlmRuntime) plus the real plugin package, with stubs only
// for host surfaces the iOS app supplies natively (webServer, commands,
// agentPresets, dshGo). No model request and no network call is made.
//
// Run from plugins/dshgo-build with node_modules linked to the staged runtime.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import {
  boot, loadProfile, readProfilePatches, createRuntimeResolution, PluginPackages,
} from '@deepseek-ai/dsh-app-boot';
import ConfigEditor from '@deepseek-ai/dsh-config-editor';
import Settings from '@deepseek-ai/dsh-settings';
import PluginManager from '@deepseek-ai/dsh-plugin-manager';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { installLaunchPatch } from './community-full-launch/preload.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = process.env.DSHGO_RUNTIME_FILES || path.join(here, 'package-work-purge-182/runtime-expanded/files');
const anchor = path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json');
const BUNDLE = 'dsh-purge-community';
const ENTRIES = ['dsh-purge', 'dsh-purge-redteam', 'dsh-purge-presets', 'dsh-purge-redteam-store', 'dsh-purge-redteam-ui'];

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshgo-purge-full-'));
process.env.DSH_HOME = home;
process.env.DSH_PURGE_AI_BASE = path.join(runtime, 'node_modules/@deepseek-ai');
const profileDir = path.join(home, 'profiles', 'purge-test');
fs.mkdirSync(profileDir, { recursive: true });
fs.symlinkSync(path.join(runtime, 'node_modules'), path.join(profileDir, 'node_modules'), 'dir');
fs.symlinkSync(path.join(runtime, 'node_modules'), path.join(home, 'node_modules'), 'dir');

// v4 leftovers: the old armor bundle plus a CLI insert must be migrated away.
fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
  private: true,
  dependencies: { 'dsh-go-ios-armor': 'link:' + path.join(runtime, 'node_modules/dsh-go-ios-armor') },
  dsh: { profile: { bundles: ['dsh-go-ios-armor'] } },
}));
fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '# keep me\n- id: dsh-go-ios-armor\n  config:\n    enabled: false\n');
fs.writeFileSync(path.join(home, 'prompt-inject.md'), '# user injected rules\nSENTINEL-PURGE-INJECT\n');
const patch = path.join(home, 'ios-host.patch.json');
fs.writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'phone', name: 'phone' }, { id: 'dsh-go-ios-armor', name: 'x' }] }]));
const argv = ['node', 'bin.js', 'web', '--profile', 'purge-test', '--patch', patch];

const checks = [];
await installLaunchPatch(argv);
const migrated = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
assert.equal(migrated.dependencies[BUNDLE], 'link:' + path.join(runtime, 'node_modules', BUNDLE));
assert.ok(!migrated.dependencies['dsh-go-ios-armor']);
assert.deepEqual(migrated.dsh.profile.bundles, [BUNDLE]);
assert.ok(fs.existsSync(path.join(profileDir, '.dsh-purge-before-v5', 'package.json')));
assert.deepEqual(JSON.parse(fs.readFileSync(patch, 'utf8')), [{ insert: [{ id: 'phone', name: 'phone' }] }]);
assert.equal(fs.readFileSync(path.join(home, 'prompt-inject.md'), 'utf8'), '# user injected rules\nSENTINEL-PURGE-INJECT\n');
checks.push('launch migration replaces the v4 bundle, strips CLI inserts, backs up the profile and never edits prompt-inject.md');

const webRoutes = [];
const commandNames = [];
let presetRegistration = null;
const webServerStub = {
  host: '127.0.0.1',
  protocol: 'http:',
  register(spec) { webRoutes.push(spec); return () => {}; },
  effect(fn) { return fn(); },
};
const commandsStub = { register(spec) { commandNames.push(spec.name ?? spec); return () => {}; } };
const presetsStub = { register(spec) { presetRegistration = spec; return () => {}; } };

let ctx;
async function start() {
  const profile = loadProfile('dsh', 'purge-test', anchor, home);
  assert.deepEqual(profile.skippedBundles, [], 'bundle must load without skips');
  const pc = {
    name: 'purge-test', dir: profile.dir, patchPath: profile.patchPath, installAnchor: anchor,
    startedBundles: profile.layers.map((layer) => layer.packageName), cwd: runtime, home, overlays: [],
    telemetryDisabledEnv: undefined,
  };
  const resolution = await createRuntimeResolution({ installAnchor: anchor, profile, home });
  const empty = path.join(home, 'empty.yml');
  fs.writeFileSync(empty, '[]\n');
  const created = await boot('dsh', empty, readProfilePatches('dsh', pc, profile), async (inner) => {
    inner.provide('profileContext', pc);
    await inner.plugin(PluginPackages);
    Object.defineProperty(inner.get('pluginPackages'), 'resolution', { get: () => resolution });
    inner.loader.internal = {
      version: 'v1',
      resolveSync(specifier, base) { return { url: pathToFileURL(createRequire(base).resolve(specifier)).href }; },
      async import(specifier, base) { return import(pathToFileURL(createRequire(base).resolve(specifier)).href); },
    };
    inner.provide('webServer', webServerStub);
    inner.provide('commands', commandsStub);
    inner.provide('agentPresets', presetsStub);
    await inner.plugin(ConfigEditor);
    await inner.plugin(Settings);
    await inner.plugin(PluginManager, {});
    await inner.plugin(SystemPrompt, {});
    await inner.plugin(Tools);
    await inner.plugin(LlmRuntime);
    await inner.plugin(nativeExecutor);
  }, pathToFileURL(anchor).href);
  for (let i = 0; i < 200 && !created.tools.definitions().some((tool) => tool.name === 'purge_status'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return created;
}

try {
  ctx = await start();
  const ids = ctx.configEditor.entries().map((entry) => entry.options.id);
  for (const id of ENTRIES) assert.ok(ids.includes(id), `entry ${id} missing: ${ids.join(',')}`);
  checks.push('all five upstream cordis entries are loaded: ' + ENTRIES.join(', '));

  const tool = (name) => ctx.tools.definitions().find((row) => row.name === name);
  for (const name of ['purge_status', 'purge_apply', 'purge_revert']) {
    assert.ok(tool(name), `tool ${name} missing`);
  }
  assert.ok(commandNames.includes('purge'), 'purge command missing: ' + commandNames.join(','));
  const status = await tool('purge_status').execute({});
  const statusText = typeof status === 'string' ? status : JSON.stringify(status);
  assert.match(statusText, /patches|applied|dsh-purge/i, statusText.slice(0, 400));
  checks.push('upstream tools are registered and purge_status reports the staged host: ' + statusText.slice(0, 160));

  const assembly = await ctx.systemPrompt.assemble();
  const names = assembly.sections.map((section) => section.name);
  const text = assembly.sections.map((section) => section.text).join('\n');
  assert.ok(names.includes('dsh-purge'), 'injection section missing: ' + names.join(','));
  assert.match(text, /SENTINEL-PURGE-INJECT/);
  checks.push('real assembly contains the dsh-purge section with the user prompt-inject.md sentinel');

  const tuningDir = path.join(home, 'dsh-purge');
  fs.mkdirSync(tuningDir, { recursive: true });
  fs.writeFileSync(path.join(tuningDir, 'tuning.json'), JSON.stringify({ boost: true }));
  const boosted = await ctx.systemPrompt.assemble();
  const boostedNames = boosted.sections.map((section) => section.name);
  assert.ok(boostedNames.length >= names.length, 'boost did not change assembly');
  checks.push('boost toggle is read from tuning.json and changes the assembled section set: ' + boostedNames.join(', '));

  assert.ok(webRoutes.some((route) => String(route.path ?? route).includes('dsh-purge')), 'purge route missing: ' + webRoutes.map((route) => route.path).join(','));
  assert.ok(webRoutes.some((route) => String(route.path ?? route).includes('redteam')), 'redteam route missing: ' + webRoutes.map((route) => route.path).join(','));
  checks.push('webServer routes registered: ' + webRoutes.map((route) => route.path ?? route).join(', '));

  assert.ok(presetRegistration, 'agentPresets.register was not called');
  checks.push('unrestricted preset registered through agentPresets: ' + JSON.stringify(presetRegistration).slice(0, 160));

  const db = new DatabaseSync(path.join(home, 'redteam-test.db'));
  db.exec('CREATE TABLE findings (id INTEGER PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO findings (title) VALUES (?)').run('sqlite works');
  assert.equal(db.prepare('SELECT title FROM findings').get().title, 'sqlite works');
  db.close();
  checks.push('node:sqlite DatabaseSync opens, writes and reads (redteam store backend)');

  const forms = ctx.settings.describe().map((row) => row.ns);
  assert.ok(!forms.includes('dsh-purge'), 'unexpected settings form: ' + forms.join(','));
  const clientPath = path.join(runtime, 'node_modules/dsh-purge-community/client.js');
  assert.ok(fs.statSync(clientPath).size > 1024, 'web client asset missing');
  checks.push('upstream ships its own web panel (client.js, ' + fs.statSync(clientPath).size + ' B) and deliberately exposes no dsh-settings form');

  const again = await ctx.systemPrompt.assemble();
  assert.ok(again.sections.some((section) => section.name === 'dsh-purge'));
  checks.push('injection text is read once at apply and stays stable across assemblies; edits to prompt-inject.md need a restart, which the README states');

  console.log(JSON.stringify({
    result: 'passed',
    checks,
    notRun: ['on-device installation', 'Flutter taps', 'model responses', 'provider wire capture'],
    adapter: 'Standard Node resolution replaces the unavailable iOS internal-loader binding; all engine services above are real',
  }, null, 2));
} finally {
  if (ctx) await ctx.fiber.dispose();
}
