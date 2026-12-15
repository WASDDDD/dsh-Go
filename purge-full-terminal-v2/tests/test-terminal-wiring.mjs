// Guards the wiring that v5.3 broke: iOS loads the *guest override* copy of
// runtime/ohos/process/runtime.mjs, so both copies must route spawnTerminal to
// the bundled light terminal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const files = process.env.DSHGO_RUNTIME_FILES || path.join(path.dirname(new URL(import.meta.url).pathname), 'package-work-purge-182/runtime-expanded/files');
const backends = [
  'runtime/ohos/process/runtime.mjs',
  'runtime/ios/guest/overrides/runtime/ohos/process/runtime.mjs',
];
for (const backend of backends) {
  const text = fs.readFileSync(path.join(files, backend), 'utf8');
  assert.equal(text.split('[dsh-go-terminal]').length, 2, `${backend}: marker`);
  assert.ok(text.includes('[dsh-go-terminal:delegate]'), `${backend}: delegate marker`);
  assert.ok(text.includes("import('../../ios/terminal/pty-lite.mjs')"), `${backend}: import`);
  assert.ok(text.includes('createTerminalSession({ ...(spec ?? {}), run: delegate })'), `${backend}: delegate wired`);
  assert.ok(text.includes('this.spawn({'), `${backend}: spawn forwarder`);
  assert.ok(!text.includes('async spawnTerminal() {'), `${backend}: original throwing method still present`);
}
const terminal = path.join(files, 'runtime/ios/terminal/pty-lite.mjs');
assert.ok(fs.statSync(terminal).size > 1024);
// Overrides keep the original module URL, so resolve the import from the host path.
const resolved = path.resolve(path.dirname(path.join(files, 'runtime/ohos/process/runtime.mjs')), '../../ios/terminal/pty-lite.mjs');
assert.equal(resolved, terminal, 'relative import must land on runtime/ios/terminal/pty-lite.mjs');
console.log(JSON.stringify({ result: 'passed', checks: ['host backend patched', 'guest override patched', 'import path resolves for both'] }, null, 2));
