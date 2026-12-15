// Lightweight iOS terminal backend for DSH Go.
//
// iOS provides no kernel PTY, so the engine's virtual subprocess backend used
// to reject every terminal with ERR_OHOS_PTY_UNAVAILABLE. This module keeps a
// persistent in-process shell (just-bash, the same interpreter the batch
// executor uses) mounted read/write on the session workspace and speaks the
// minimal SubprocessTerminalHandle contract the terminal services consume:
// { pid, output: AsyncIterable<Uint8Array>, write(data), resize(), terminate(),
//   done: Promise<{ exitCode, signal }> }.
//
// Commands are split over two layers:
//   * coreutils-style text commands and shell builtins run on just-bash;
//   * commands the engine already implements as virtual subprocesses are
//     forwarded to the injected `run` delegate, so the terminal uses exactly
//     the same execution path as the agent's shell tools.
// Interactive TUIs and anything needing a real TTY are reported as unsupported
// instead of pretending to run.
import { posix, join } from 'node:path';
import { statSync } from 'node:fs';
import { Bash, ReadWriteFs } from '../../ohos/process/build/just-bash/index.js';

// Commands the engine implements itself (worker / owned-git).
export const VIRTUAL_COMMANDS = Object.freeze(['node', 'git', 'bash', 'sh', 'rg']);
// Commands routed to the App's Linux guest (TinyEMU VM); need App Linux enabled.
export const LINUX_GUEST_COMMANDS = Object.freeze(['python3', 'python', 'pip', 'pip3', 'gh', 'linux']);

const DELEGATE_KINDS = new Map([
  ...VIRTUAL_COMMANDS.map(name => [name, 'virtual']),
  ...LINUX_GUEST_COMMANDS.map(name => [name, 'linux-guest']),
]);

const BANNER = [
  'DSH Go iOS 终端：工作区内的 POSIX 文本命令可直接使用。',
  'node / git / bash / sh 走引擎虚拟子进程；python / pip 需在设置中打开「App 内 Linux」。',
  '交互式全屏程序仍需连接电脑执行。',
  '',
].join('\r\n');

class ChunkQueue {
  #chunks = [];
  #waiters = [];
  #ended = false;
  push(chunk) {
    if (this.#ended) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: chunk, done: false });
    else this.#chunks.push(chunk);
  }
  end() {
    if (this.#ended) return;
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.#chunks.length) return Promise.resolve({ value: this.#chunks.shift(), done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.#waiters.push(resolve));
      },
    };
  }
}

const withinRoot = (root, target) => root === '/' ? target.startsWith('/') : target === root || target.startsWith(`${root}/`);
const unquote = value => {
  const text = value.trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
};

// Quote-aware, backslash-aware completeness check for a shell line.
function isComplete(line) {
  let single = false;
  let double = false;
  let escaped = false;
  for (const char of line) {
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && !single) { escaped = true; continue; }
    if (char === "'" && !double) { single = !single; continue; }
    if (char === '"' && !single) { double = !double; continue; }
  }
  if (single || double) return false;
  if (escaped) return false;
  const trimmed = line.trimEnd();
  return !(trimmed.endsWith('|') || trimmed.endsWith('&&') || trimmed.endsWith('||') || trimmed.endsWith('\\'));
}

// Quote-aware split into argv tokens. Returns null when quotes are unbalanced.
function tokenize(line) {
  const tokens = [];
  let current = '';
  let single = false;
  let double = false;
  let escaped = false;
  let started = false;
  for (const char of line) {
    if (escaped) { current += char; started = true; escaped = false; continue; }
    if (char === '\\' && !single) { escaped = true; continue; }
    if (char === "'" && !double) { single = !single; started = true; continue; }
    if (char === '"' && !single) { double = !double; started = true; continue; }
    if (!single && !double && /\s/.test(char)) {
      if (started || current) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    current += char;
    started = true;
  }
  if (escaped || single || double) return null;
  if (started || current.length) tokens.push(current);
  return tokens;
}

// True when the line combines commands or redirects; such lines stay on just-bash.
function hasCompound(line) {
  let single = false;
  let double = false;
  let escaped = false;
  for (const char of line) {
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && !single) { escaped = true; continue; }
    if (char === "'" && !double) { single = !single; continue; }
    if (char === '"' && !single) { double = !double; continue; }
    if (!single && !double && /[|&;<>$()`]/.test(char)) return true;
  }
  return false;
}

/**
 * Create the terminal handle the engine's terminal services attach to.
 *
 * `spec.run(request, handlers)` is the optional virtual-subprocess delegate.
 * request = { argv, cwd, env, kind, policy? }; handlers =
 * { onData(chunk, stream), signal }. It resolves to { exitCode }.
 */
export async function createTerminalSession(spec = {}) {
  const cwd = spec.cwd;
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('terminal: cwd must be absolute');
  let root;
  try { root = statSync(cwd).isDirectory() ? cwd : undefined; } catch { root = undefined; }
  if (!root) throw Object.assign(new Error(`terminal: workspace does not exist: ${cwd}`), { code: 'ENOENT' });

  // The shell sees the workspace as its filesystem root ("/"), but the virtual
  // subprocess delegate needs the real absolute path the engine authorizes.
  const realPath = virtual => virtual === '/' ? root : join(root, virtual.replace(/^\/+/, ''));

  const fs = new ReadWriteFs({ root, allowSymlinks: false, maxFileReadSize: 8 * 1024 * 1024 });
  const env = { HOME: '/', PATH: '/usr/bin:/bin', TERM: 'dumb', PWD: '/', ...(spec.env ?? {}) };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const bash = new Bash({
    fs,
    cwd: '/',
    env,
    executionLimits: { maxCommandCount: 500, maxLoopIterations: 10000 },
  });
  const runner = typeof spec.run === 'function' ? spec.run : undefined;

  const output = new ChunkQueue();
  const done = Promise.withResolvers();
  let queue = Promise.resolve();
  let buffer = '';
  let continuation = false;
  let closed = false;
  let currentCwd = '/';
  let activeJob;

  const emit = text => { if (!closed && text) output.push(Buffer.from(text, 'utf8')); };
  const promptText = () => (continuation ? '> ' : `${currentCwd === '/' ? '~' : currentCwd} $ `);
  const prompt = () => emit(promptText());

  const listKnownCommands = () => [...VIRTUAL_COMMANDS, ...LINUX_GUEST_COMMANDS].join(' ');

  const run = async line => {
    if (!line.trim() || line.trim() === ':') return;
    const trimmed = line.trim();

    const plainCd = /^cd(?:\s+(.*))?$/.exec(trimmed);
    if (plainCd) {
      const argument = unquote(plainCd[1] ?? '/') || '/';
      const target = posix.resolve(currentCwd, argument);
      if (!withinRoot('/', target)) return emit(`cd: 不能离开工作区\r\n`);
      try {
        const info = await fs.stat(target);
        if (!info.isDirectory) return emit(`cd: 不是目录: ${argument}\r\n`);
      } catch {
        return emit(`cd: 没有这个目录: ${argument}\r\n`);
      }
      currentCwd = target;
      return;
    }
    const assignment = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
    if (assignment) {
      env[assignment[1]] = unquote(assignment[2]);
      return;
    }
    // The shell's filesystem is rooted at the workspace, so report the real
    // absolute path the delegate uses instead of the in-shell "/".
    if (/^pwd(?:\s+(?:-P|-L))?$/.test(trimmed)) {
      emit(`${realPath(currentCwd)}\r\n`);
      return;
    }
    if (trimmed === 'exit' || trimmed === 'logout') {
      terminate();
      return;
    }
    if (/^which(?:\s+(.*))?$/.test(trimmed)) {
      const requested = /^which\s+(.*)$/.exec(trimmed)?.[1]?.trim();
      const names = requested ? requested.split(/\s+/).filter(Boolean) : listKnownCommands().split(' ');
      let found = false;
      for (const name of names) {
        if (VIRTUAL_COMMANDS.includes(name)) { emit(`${name}\r\n`); found = true; }
        else if (LINUX_GUEST_COMMANDS.includes(name)) { emit(`${name}  (App 内 Linux)\r\n`); found = true; }
        else if (!requested) emit(`${name}\r\n`);
      }
      if (!found && !requested) found = true;
      if (!found) emit(`(exit 1)\r\n`);
      return;
    }
    if (trimmed === 'help' || trimmed === '--help') {
      emit('已开启：POSIX 文本命令（ls/cat/grep/sed/awk/find/jq/…）；\r\n');
      emit(`虚拟子进程：${VIRTUAL_COMMANDS.join(' ')}；\r\n`);
      emit(`App 内 Linux：${LINUX_GUEST_COMMANDS.join(' ')}（需在设置中开启）；\r\n`);
      emit('限制：复合语句（管道/重定向/&&/分号）不走转发；全屏交互程序需连电脑。\r\n');
      return;
    }

    // Forward single, simple commands the engine implements itself.
    if (runner && !hasCompound(trimmed)) {
      const tokens = tokenize(trimmed);
      const kind = tokens?.length ? DELEGATE_KINDS.get(tokens[0]) : undefined;
      if (kind) {
        const controller = new AbortController();
        activeJob = controller;
        const policy = kind === 'linux-guest' ? { workspaceRoot: root, mode: 'workspace-write' } : undefined;
        try {
          const result = await runner(
            { argv: tokens, cwd: realPath(currentCwd), env, kind, policy },
            {
              signal: controller.signal,
              onData: (chunk, stream) => {
                const text = Buffer.from(chunk).toString('utf8').replace(/\n/g, '\r\n');
                if (text) emit(text);
              },
            },
          );
          const code = result?.exitCode ?? 0;
          if (code !== 0) emit(`(exit ${code})\r\n`);
        } catch (error) {
          emit(`${error?.message ?? error}\r\n`);
          emit(`(exit ${Number.isInteger(error?.exitCode) ? error.exitCode : 1})\r\n`);
        } finally {
          activeJob = undefined;
        }
        return;
      }
    }

    try {
      const result = await bash.exec(line, { cwd: currentCwd, env });
      if (result.stdout) emit(result.stdout.replace(/\n/g, '\r\n'));
      if (result.stderr) emit(result.stderr.replace(/\n/g, '\r\n'));
      if (result.exitCode !== 0 && !result.stderr) emit(`(exit ${result.exitCode})\r\n`);
    } catch (error) {
      emit(`${error?.message ?? error}\r\n`);
    }
  };

  const submit = async () => {
    const line = buffer;
    buffer = '';
    continuation = false;
    try {
      await run(line);
    } finally {
      // Commands can run for a long time (node/git), so the prompt is emitted
      // when they finish rather than blocking the input stream.
      prompt();
    }
  };

  const feed = async data => {
    const text = String(data);
    for (const char of text) {
      if (char === '\r' || char === '\n') {
        if (continuation || isComplete(buffer)) { emit('\r\n'); submit(); }
        else { buffer += '\n'; continuation = true; emit('\r\n'); prompt(); }
        continue;
      }
      if (char === '\u0003') {
        if (activeJob) activeJob.abort();
        buffer = '';
        continuation = false;
        emit('^C\r\n');
        prompt();
        continue;
      }
      if (char === '\u0004') { if (!buffer) { terminate(); return; } continue; }
      if (char === '\u007f' || char === '\b') {
        if (buffer.length) { buffer = buffer.slice(0, -1); emit('\b \b'); }
        continue;
      }
      if (char === '\t') { buffer += '  '; emit('  '); continue; }
      if (char === '\u001b') { continue; }
      if (char < ' ') continue;
      buffer += char;
      emit(char);
    }
  };

  function terminate() {
    if (closed) return;
    if (activeJob) activeJob.abort();
    emit('\r\n已结束终端会话。\r\n');
    closed = true;
    output.end();
    done.resolve({ exitCode: 0, signal: null });
  }

  emit(BANNER);
  prompt();

  return {
    pid: 0,
    output,
    write(data) {
      if (closed) return Promise.resolve();
      queue = queue.then(() => feed(data)).catch(error => { emit(`${error?.message ?? error}\r\n`); });
      return queue;
    },
    resize() {},
    terminate,
    done: done.promise,
  };
}
