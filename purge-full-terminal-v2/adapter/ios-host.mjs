// iOS host adapter for DSH Go. Added by the DSH Go packaging, not upstream.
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
