"""Install the iOS light terminal into an expanded dsh runtime.

The engine's virtual subprocess backend normally refuses every terminal with
ERR_OHOS_PTY_UNAVAILABLE because iOS has no kernel PTY. We ship a line-mode
shell (runtime/ios/terminal/pty-lite.mjs) and route spawnTerminal to it, while
keeping the original error when the module is absent (e.g. Android/OHOS).

The shell runs POSIX text commands on the bundled just-bash interpreter, and
forwards the commands the engine already implements as virtual subprocesses
(node/git/bash/sh, plus python/pip/gh/linux through the App's Linux guest) to
this.spawn, so the terminal uses the same execution path as the agent's shell
tools.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / 'terminal' / 'pty-lite.mjs'
TARGET = 'runtime/ios/terminal/pty-lite.mjs'
BACKENDS = (
    'runtime/ohos/process/runtime.mjs',
    # The iOS guest override replaces the host module at load time; this is the
    # copy the terminal actually executes.
    'runtime/ios/guest/overrides/runtime/ohos/process/runtime.mjs',
)
MARKER = '[dsh-go-terminal]'
DELEGATE_MARKER = '[dsh-go-terminal:delegate]'
ANCHOR = """  async spawnTerminal() {
    throw Object.assign(new Error('iOS 本机没有 PTY，可以连接电脑执行'), { code: 'ERR_OHOS_PTY_UNAVAILABLE' });
  }"""
SPAWN_TERMINAL_HEAD = '  async spawnTerminal(spec) {'
SPAWN_TERMINAL_TAIL = '\n  }\n'
PATCHED = """  async spawnTerminal(spec) {
     // [dsh-go-terminal] iOS ships no kernel PTY; use the bundled line-mode shell.
     // [dsh-go-terminal:delegate] Commands the engine already implements are
     // forwarded to this.spawn so the terminal runs the same virtual subprocess
     // path as the agent shell tools.
     try {
       const { createTerminalSession } = await import('../../ios/terminal/pty-lite.mjs');
       const delegate = typeof this?.spawn === 'function' ? async (request, handlers) => {
         const handle = this.spawn({
           argv: request.argv,
           cwd: request.cwd,
           env: { ...(spec?.env ?? {}), ...(request.env ?? {}) },
           stdio: { stdin: { data: '' }, stdout: 'pipe', stderr: 'pipe' },
           graceMs: 120000,
           policy: request.policy,
           signal: handlers?.signal,
         });
         for (const label of ['stdout', 'stderr']) {
           const stream = handle?.[label];
           if (stream?.on) stream.on('data', chunk => handlers?.onData?.(chunk, label));
         }
         try {
           const outcome = await handle.done;
           return { exitCode: outcome?.exitCode ?? 0 };
         } catch (error) {
           const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
           handlers?.onData?.(Buffer.from(`${error?.message ?? error}\\n`, 'utf8'), 'stderr');
           return { exitCode };
         }
       } : undefined;
       return await createTerminalSession({ ...(spec ?? {}), run: delegate });
     } catch (error) {
       if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'ENOENT') {
         throw Object.assign(new Error('iOS 本机没有 PTY，可以连接电脑执行'), { code: 'ERR_OHOS_PTY_UNAVAILABLE' });
       }
       throw error;
     }
   }"""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def replace_spawn_terminal(text: str, replacement: str) -> str:
    """Replace the whole spawnTerminal method body, ignoring its current shape."""
    start = text.index(SPAWN_TERMINAL_HEAD)
    end = text.index(SPAWN_TERMINAL_TAIL, start) + len(SPAWN_TERMINAL_TAIL)
    return text[:start] + replacement + text[end:]


def patch_one(backend: Path) -> dict:
    relative = backend.as_posix()
    text = backend.read_text()
    if DELEGATE_MARKER in text:
        status = 'already-applied'
    elif MARKER in text:
        # v1 terminal patch present: upgrade its body to the delegating one.
        text = replace_spawn_terminal(text, PATCHED)
        backend.write_text(text)
        status = 'upgraded'
    else:
        count = text.count(ANCHOR)
        if count != 1:
            raise ValueError(f'terminal anchor expected once in {relative}, found {count}')
        text = text.replace(ANCHOR, PATCHED)
        backend.write_text(text)
        status = 'applied'
    after = backend.read_text()
    if after.count(MARKER) != 1 or DELEGATE_MARKER not in after:
        raise ValueError(f'terminal marker missing after patch: {relative}')
    return {'backend': relative, 'status': status, 'sha256': sha256(after.encode())}


def install(files: Path) -> dict:
    payload = SOURCE.read_bytes()
    destination = files / TARGET
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(payload)
    patched = [patch_one(files / backend) for backend in BACKENDS]
    return {
        'file': TARGET,
        'bytes': len(payload),
        'sha256': sha256(payload),
        'delegate': True,
        'backends': patched,
    }


if __name__ == '__main__':
    import argparse
    import json

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('files', type=Path, help='expanded runtime files directory')
    args = parser.parse_args()
    print(json.dumps(install(args.files), ensure_ascii=False, indent=2))
