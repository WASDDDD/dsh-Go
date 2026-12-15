"""Stage the full upstream dsh-purge tree for DSH Go, with the iOS host adapter.

The vendored reference stays pristine; this script builds plugin/community-full,
inserts lib/ios-host.mjs, makes exactly two upstream edits (one per file), and
writes ADAPTER.patch plus a per-file manifest for the delivery report.
"""
from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import pathlib
import shutil

ROOT = pathlib.Path(__file__).resolve().parent

IOS_HOST = '''// iOS host adapter for DSH Go. Added by the DSH Go packaging, not upstream.
//
// The upstream plugin discovers the host it patches from Electron/npm layouts.
// On iOS the engine ships inside the app bundle at $DSH_HOME/dsh-runtime*/files,
// so discovery is a bounded scan and restart means "quit and reopen the app".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Upstream patch tables index the @deepseek-ai directory itself.
function isAiBase(dir) {
  try {
    return fs.statSync(path.join(dir, "dsh-agent-instructions", "lib")).isDirectory();
  } catch {
    return false;
  }
}

function asAiBase(dir) {
  if (!dir) return null;
  const normalized = path.normalize(dir);
  if (isAiBase(normalized)) return normalized;
  const nested = path.join(normalized, "node_modules", "@deepseek-ai");
  return isAiBase(nested) ? nested : null;
}

/** The @deepseek-ai directory the patch table targets, or null. */
export function iosAiBase(env = process.env) {
  const explicit = asAiBase(env.DSH_PURGE_AI_BASE);
  if (explicit) return explicit;
  const home = env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const roots = [];
  try {
    for (const name of fs.readdirSync(home)) {
      if (name === "dsh-runtime" || name.startsWith("dsh-runtime-")) roots.push(path.join(home, name));
    }
  } catch {
    /* home may not exist yet */
  }
  roots.push(path.join(home, "dsh-runtime"));
  for (const root of roots) {
    for (const cand of [root, path.join(root, "files"), path.join(root, "runtime", "files")]) {
      const found = asAiBase(cand);
      if (found) return found;
    }
  }
  return null;
}

export const IOS_RESTART_MESSAGE =
  "补丁已写入。iOS 不能自行重启进程：请完全退出并重新打开 DSH Go，补丁才会加载。";

/** The web surface asks for a restart; iOS can only tell the user to reopen the app. */
export function iosRestartRequest() {
  return { restarting: false, manual: true, message: IOS_RESTART_MESSAGE };
}

export function isIosHost(env = process.env) {
  return env.DSH_PURGE_IOS === "1";
}
'''

CORE_IMPORT_ANCHOR = 'import { createHash } from "node:crypto";\n'
CORE_IMPORT_ADD = 'import { createHash } from "node:crypto";\nimport { iosAiBase } from "./ios-host.mjs";\n'

CORE_FIND_OLD = '''export function findAiBase() {
  return remember("ai", () => {
    if (adapterFor(detectSurface()) === "desktop") return findAiBaseDesktop();
    return findAiBaseWeb();
  });
}
'''
CORE_FIND_NEW = '''export function findAiBase() {
  return remember("ai", () => {
    if (adapterFor(detectSurface()) === "desktop") return findAiBaseDesktop();
    return iosAiBase() || findAiBaseWeb();
  });
}
'''

WEB_IMPORT_ANCHOR = 'import * as core from "./core.js";\n'
WEB_IMPORT_ADD = 'import * as core from "./core.js";\nimport { iosRestartRequest, isIosHost } from "./ios-host.mjs";\n'

WEB_RESTART_OLD = '''export function scheduleRestart(request, ctx, options = {}) {
  const check = () => ctx == null && !request ? null : webRestartDeferral(ctx);
'''
WEB_RESTART_NEW = '''export function scheduleRestart(request, ctx, options = {}) {
  if (isIosHost()) return iosRestartRequest();
  const check = () => ctx == null && !request ? null : webRestartDeferral(ctx);
'''


def replace_once(text: str, old: str, new: str, label: str) -> str:
    count = text.count(old)
    if count != 1:
        raise SystemExit(f"{label}: expected 1 anchor, found {count}")
    return text.replace(old, new, 1)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description="Stage the upstream dsh-purge tree with the iOS host adapter.")
    parser.add_argument("--source", default=str(ROOT / "vendor-reference" / "kingcharles-1.7.26"))
    parser.add_argument("--dest", default=str(ROOT / "community-full"))
    parser.add_argument("--manifest", default=str(ROOT / "community-full-manifest.json"))
    args = parser.parse_args()
    SRC = pathlib.Path(args.source)
    DST = pathlib.Path(args.dest)
    MANIFEST = pathlib.Path(args.manifest)

    receipt_path = SRC / "SOURCE-RECEIPT.json"
    if not receipt_path.is_file():
        raise SystemExit(f"{receipt_path} missing; fetch the reference tree first")
    source_receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    version = source_receipt["version"]
    commit = source_receipt["commit"]
    pkg_in = json.loads((SRC / "package.json").read_text(encoding="utf-8"))
    if pkg_in.get("version") != version:
        raise SystemExit(f"package.json version {pkg_in.get('version')!r} != receipt {version!r}")

    if DST.exists():
        raise SystemExit(f"{DST} already exists; inspect before replacing")
    shutil.copytree(SRC, DST, ignore=shutil.ignore_patterns("SOURCE-RECEIPT.json", ".git"))

    (DST / "lib" / "ios-host.mjs").write_text(IOS_HOST, encoding="utf-8")

    before = {}
    core_path = DST / "lib" / "core.js"
    web_path = DST / "lib" / "web.js"
    for p in (core_path, web_path):
        before[p.name] = p.read_text(encoding="utf-8")

    core_text = replace_once(before["core.js"], CORE_IMPORT_ANCHOR, CORE_IMPORT_ADD, "core import")
    core_text = replace_once(core_text, CORE_FIND_OLD, CORE_FIND_NEW, "core findAiBase")
    core_path.write_text(core_text, encoding="utf-8")

    web_text = replace_once(before["web.js"], WEB_IMPORT_ANCHOR, WEB_IMPORT_ADD, "web import")
    web_text = replace_once(web_text, WEB_RESTART_OLD, WEB_RESTART_NEW, "web scheduleRestart")
    web_path.write_text(web_text, encoding="utf-8")

    # package.json: keep the upstream version, only declare the adapter.
    pkg_path = DST / "package.json"
    pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    pkg["dshIosAdapter"] = {
        "version": 1,
        "target": "DSH Go 1.8.2 / dsh 0.2.2-rc.1",
        "files": ["lib/ios-host.mjs", "lib/core.js", "lib/web.js"],
        "note": "iosAiBase discovery + manual restart; no behavior change when DSH_PURGE_IOS is unset",
    }
    pkg_path.write_text(json.dumps(pkg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    diff_parts = []
    for name, old_text in before.items():
        new_text = (DST / "lib" / name).read_text(encoding="utf-8")
        diff_parts.extend(
            difflib.unified_diff(
                old_text.splitlines(keepends=True),
                new_text.splitlines(keepends=True),
                fromfile=f"a/lib/{name}",
                tofile=f"b/lib/{name}",
            )
        )
    diff_parts.extend(
        difflib.unified_diff(
            [],
            IOS_HOST.splitlines(keepends=True),
            fromfile="/dev/null",
            tofile="b/lib/ios-host.mjs",
        )
    )
    (DST / "ADAPTER.patch").write_text("".join(diff_parts), encoding="utf-8")

    (DST / "IOS-ADAPTER.md").write_text(
        "# iOS adapter (DSH Go packaging)\n\n"
        f"Upstream: kingcharleslzy-ai/dsh-purge {version}, commit {commit} (MIT).\n\n"
        "Added `lib/ios-host.mjs` and two single-line call-site edits:\n\n"
        "- `lib/core.js` `findAiBase()`: try `iosAiBase()` before the web/desktop lookup.\n"
        "  It reads `DSH_PURGE_AI_BASE`, else scans `$DSH_HOME/dsh-runtime*/files` for\n"
        "  `node_modules/@deepseek-ai/dsh/package.json`. Returns null when absent, so\n"
        "  non-iOS layouts behave exactly as upstream.\n"
        "- `lib/web.js` `scheduleRestart()`: when `DSH_PURGE_IOS=1`, return\n"
        "  `{restarting:false, manual:true, message}` instead of spawning a helper\n"
        "  (iOS has no child processes); the user reopens the app.\n\n"
        "No patch table, prompt, preset, redteam, or maintenance logic is modified.\n",
        encoding="utf-8",
    )

    rows = []
    for path in sorted(DST.rglob("*")):
        if not path.is_file():
            continue
        data = path.read_bytes()
        rows.append({"path": path.relative_to(DST).as_posix(), "bytes": len(data), "sha256": sha256(data)})
    manifest = {
        "upstream": "kingcharleslzy-ai/dsh-purge",
        "commit": commit,
        "version": version,
        "adapterFiles": ["lib/ios-host.mjs", "lib/core.js", "lib/web.js", "ADAPTER.patch", "IOS-ADAPTER.md", "package.json"],
        "files": rows,
    }
    MANIFEST.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps({"destination": str(DST), "files": len(rows), "bytes": sum(r["bytes"] for r in rows)}))


if __name__ == "__main__":
    main()
