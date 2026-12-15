// Tests for the bundled iOS line-mode terminal.
// Part 1 exercises the pure-JS shell (just-bash) path.
// Part 2 exercises the virtual-subprocess delegate that routes the engine's own
// commands (node/git/bash/sh/rg) through this.spawn, plus the linux-guest
// commands and Ctrl-C interruption.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const terminalDir = process.env.DSHGO_RUNTIME_FILES || './package-work-purge-182/runtime-expanded/files';
const { createTerminalSession } = await import(
  terminalDir + '/runtime/ios/terminal/pty-lite.mjs');

const root = mkdtempSync(join(tmpdir(), 'dshterm-'));
writeFileSync(join(root, 'hello.txt'), 'hi there\n');
mkdirSync(join(root, 'sub'));

const checks = [];
const check = (name, ok) => checks.push([name, ok]);
let lastOutput = '';

const readAll = async session => {
  let seen = '';
  const reader = (async () => {
    for await (const chunk of session.output) seen += Buffer.from(chunk).toString('utf8');
  })();
  const type = async text => {
    await session.write(text);
    await new Promise(resolve => setTimeout(resolve, 50));
  };
  return { get seen() { return seen; }, type, reader };
};

// ---------------------------------------------------------------- part 1: shell
{
  const session = await createTerminalSession({ cwd: root, env: {}, cols: 80, rows: 24 });
  const helper = await readAll(session);
  const { type, reader } = helper;
  await type('pwd\r');
  await type('ls\r');
  await type('echo made > note.txt\r');
  await type('cat note.txt\r');
  await type('cd sub\r');
  await type('pwd\r');
  await type('cat ../hello.txt\r');
  await type('cd ..\r');
  await type('cat /etc/passwd\r');
  await type('cd ..\r');
  await type('grep -n hi hello.txt\r');
  await type('exit\r');
  await session.done;
  await reader;
  const seen = helper.seen;
  const clean = seen.replace(/\r/g, '');
  check('banner', clean.includes('iOS 终端') && clean.includes('App 内 Linux'));
  check('pwd root', clean.includes('\n' + root + '\n'));
  check('ls shows file', clean.includes('hello.txt') && clean.includes('sub'));
  check('write file', existsSync(join(root, 'note.txt')) && readFileSync(join(root, 'note.txt'), 'utf8') === 'made\n');
  check('cat file', clean.includes('made'));
  check('cd sub prompt', clean.includes('/sub $'));
  check('nested path ok', clean.includes('hi there'));
  check('cd .. back', clean.includes('~ $'));
  check('root cd .. stays', /cd \.\.\r?\n~ \$/.test(seen));
  check('escape denied', clean.includes('No such file or directory'));
  check('grep works', clean.includes('1:hi there'));
  check('exit banner', clean.includes('已结束终端会话'));
}

// ------------------------------------------------- part 2: virtual-subprocess delegate
{
  const delegated = [];
  const run = async (request, handlers) => {
    delegated.push({
      argv: [...request.argv],
      cwd: request.cwd,
      kind: request.kind,
      policy: request.policy,
    });
    if (request.argv[1] === 'boom') {
      const error = new Error('虚拟子进程启动失败');
      error.exitCode = 7;
      throw error;
    }
    if (request.argv[1] === 'slow') {
      // Block until the terminal interrupts us, proving Ctrl-C reaches the job.
      await new Promise((resolve, reject) => {
        if (handlers.signal.aborted) {
          reject(Object.assign(new Error('中断'), { exitCode: 130 }));
          return;
        }
        handlers.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('中断'), { exitCode: 130 }));
        }, { once: true });
      });
      return { exitCode: 0 };
    }
    handlers.onData(Buffer.from(`delegated:${request.argv.join(' ')}\n`, 'utf8'), 'stdout');
    return { exitCode: 0 };
  };

  const session = await createTerminalSession({ cwd: root, env: {}, cols: 80, rows: 24, run });
  const helper = await readAll(session);
  const { type, reader } = helper;
  await type('help\r');
  await type('node -e "console.log(1)"\r');
  await type('git status\r');
  await type('python3 -V\r');
  await type('ls | grep hi\r');
  await type('which node\r');
  await type('which python3\r');
  await type('which ls\r');
  await type('node boom\r');
  await type('node slow\r');
  await new Promise(resolve => setTimeout(resolve, 80));
  await type('\u0003');
  await new Promise(resolve => setTimeout(resolve, 60));
  await type('exit\r');
  await session.done;
  await reader;
  const seen = helper.seen;
  const clean = seen.replace(/\r/g, '');
  lastOutput = seen;

  const nodeCall = delegated.find(entry => entry.argv[0] === 'node');
  const gitCall = delegated.find(entry => entry.argv[0] === 'git');
  const pyCall = delegated.find(entry => entry.argv[0] === 'python3');
  const slowCall = delegated.find(entry => entry.argv[1] === 'slow');
  check('help lists delegate commands', clean.includes('虚拟子进程') && clean.includes('App 内 Linux'));
  check('node delegated', nodeCall?.argv?.[0] === 'node' && nodeCall.kind === 'virtual');
  check('node keeps quoted args', nodeCall?.argv?.[2] === 'console.log(1)');
  check('node output forwarded', clean.includes('delegated:node -e console.log(1)'));
  check('git delegated', gitCall?.kind === 'virtual' && clean.includes('delegated:git status'));
  check('python3 delegated as linux-guest', pyCall?.kind === 'linux-guest');
  check('python3 gets workspace policy', pyCall?.policy?.mode === 'workspace-write'
    && pyCall?.policy?.workspaceRoot === root);
  check('delegate cwd is the real workspace path', nodeCall?.cwd === root && pyCall?.cwd === root);
  check('compound command not delegated', !delegated.some(entry => entry.argv[0] === 'ls'));
  check('which reports virtual command', clean.includes('which node') && /\nnode\n/.test(clean));
  check('which reports linux command', clean.includes('python3  (App 内 Linux)'));
  check('which misses for shell builtin', clean.includes('(exit 1)'));
  check('failure echoes message and code', clean.includes('虚拟子进程启动失败') && clean.includes('(exit 7)'));
  check('ctrl-c aborts job', slowCall !== undefined && clean.includes('(exit 130)'));
  check('prompt survives interrupt', /\(exit 130\)\r?\n[^\r\n]*\$ /.test(seen));
}

let failed = 0;
for (const [name, ok] of checks) {
  console.log(ok ? 'PASS' : 'FAIL', name);
  if (!ok) failed += 1;
}
if (failed) {
  console.log('--- OUTPUT ---\n' + lastOutput);
  process.exit(1);
}
console.log('all', checks.length, 'checks passed');
