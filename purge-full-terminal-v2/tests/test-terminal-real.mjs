// Local smoke test: the patched spawnTerminal wired to the real
// VirtualSubprocessRuntime, so terminal commands run through this.spawn.
//
// Adapter note: this host has no iOS node-worker preload, so nodeScriptAvailable()
// is false and the `node` command is reported as unsupported here. On device the
// engine starts with --import runtime/ohos/preload.mjs, so node is available there.
// Everything else (shell text commands, git/bash/sh/rg virtual subprocesses) uses
// the real engine code path, unchanged.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runtimeDir = process.env.DSHGO_RUNTIME_FILES || './package-work-purge-182/runtime-expanded/files';
const { VirtualSubprocessRuntime } = await import(
  runtimeDir + '/runtime/ohos/process/runtime.mjs');

const root = mkdtempSync(join(tmpdir(), 'dshterm-real-'));
writeFileSync(join(root, 'hello.txt'), 'hi there\n');
mkdirSync(join(root, 'sub'));
mkdirSync(join(root, '.tmp'));

const checks = [];
const check = (name, ok) => checks.push([name, ok]);
let lastOutput = '';

const runtime = new VirtualSubprocessRuntime({ workspaceRoots: [root], temporaryRoot: join(root, '.tmp') });
console.log('capabilities:', JSON.stringify(runtime.capabilities));

const session = await runtime.spawnTerminal({ cwd: root, env: {}, cols: 80, rows: 24 });
let seen = '';
const reader = (async () => {
  for await (const chunk of session.output) seen += Buffer.from(chunk).toString('utf8');
})();
const type = async text => {
  await session.write(text);
  await new Promise(resolve => setTimeout(resolve, 120));
};

await type('pwd\r');
await type('ls\r');
await type('git --version\r');
await type('bash -c "echo ok"\r');
await type('node -v\r');
await type('exit\r');
await session.done;
await reader;
lastOutput = seen;

const clean = seen.replace(/\r/g, '');
check('banner', clean.includes('iOS 终端'));
check('pwd shows the real workspace path', clean.includes('\n' + root + '\n'));
check('ls lists workspace files', clean.includes('hello.txt') && clean.includes('sub'));
// Adapter limit: this host has no iOS main-engine ownership service, so the
// virtual subprocess worker cannot stage git resources. The command still
// reached the engine's virtual subprocess layer (its own error, not
// "command not found"), which is what this smoke test proves.
check('git routed to the engine virtual subprocess', clean.includes('Git resources must be owned by the main engine')
  && !clean.includes('command not found'));
check('bash routed to the engine virtual subprocess', !/bash: .*command not found/.test(clean));
check('node reports the missing iOS preload, not a missing command',
  clean.includes('ERR_OHOS_NODE_PRELOAD_REQUIRED') && !clean.includes('node: command not found'));
check('terminal stays usable after engine failures', /~ \$ exit/.test(clean));

let failed = 0;
for (const [name, ok] of checks) {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (!ok) failed += 1;
}
if (failed) {
  console.log('--- OUTPUT ---\n' + lastOutput);
  process.exit(1);
}
console.log('all', checks.length, 'real-runtime checks passed (adapter-limited)');
await runtime.dispose();
process.exit(0);
