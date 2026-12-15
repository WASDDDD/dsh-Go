// Apply the staged dsh-purge host patch table to a staged DSH Go runtime.
//
// Usage: DSH_HOME=<staging-home> DSH_PURGE_AI_BASE=<runtime-files> \
//          node purge-apply.mjs <report.json> [--revert]
//
// The package used is whatever ships in the staged runtime:
//   <files>/node_modules/dsh-purge-community/lib/core.js
// (override with DSH_PURGE_PACKAGE=<dir>). The source tree is only a fallback.
// Runs against the staged tree only; the device copy is patched again by the
// user's own apply action. No profile, prompt, or model setting is touched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rawBase = process.env.DSH_PURGE_AI_BASE;
const dshHome = process.env.DSH_HOME;
if (!rawBase || !path.isAbsolute(rawBase)) throw new Error('DSH_PURGE_AI_BASE must be absolute');

function pickCore() {
  const candidates = [];
  if (process.env.DSH_PURGE_PACKAGE) candidates.push(path.join(process.env.DSH_PURGE_PACKAGE, 'lib', 'core.js'));
  candidates.push(path.join(path.dirname(rawBase), 'dsh-purge-community', 'lib', 'core.js'));
  candidates.push(path.join(here, 'community-full', 'lib', 'core.js'));
  for (const file of candidates) if (fs.existsSync(file)) return file;
  throw new Error('dsh-purge-community package not found; tried: ' + candidates.join(', '));
}
const corePath = pickCore();
const core = await import(pathToFileURL(corePath).href);
const { ALL_PATCHES, applyPatches, patchStatusDetail, revertAll, backupAll } = core;
function asAiBase(dir) {
  if (!dir) return null;
  const normalized = path.normalize(dir);
  if (fs.existsSync(path.join(normalized, 'dsh-agent-instructions/lib'))) return normalized;
  const nested = path.join(normalized, 'node_modules/@deepseek-ai');
  return fs.existsSync(path.join(nested, 'dsh-agent-instructions/lib')) ? nested : null;
}
const aiBase = asAiBase(rawBase);
if (!aiBase) throw new Error('DSH_PURGE_AI_BASE is not an @deepseek-ai engine directory');
process.env.DSH_PURGE_AI_BASE = aiBase;
const out = path.resolve(process.argv[2] || 'purge-apply-report.json');
const revert = process.argv.includes('--revert');
const surface = 'web';

let applied = null;
let baseline = null;
if (revert) {
  applied = await revertAll(aiBase, { surface, dshHome });
} else {
  // Revert needs the sibling .dshpurge.bak baselines; make them before writing.
  const made = await backupAll(aiBase);
  if (made.errors.length) throw new Error('baseline backup failed: ' + JSON.stringify(made.errors.slice(0, 3)));
  baseline = { made: made.made.length, skipped: made.skippedUser.length };
  applied = await applyPatches(aiBase, ALL_PATCHES, { surface, dshHome });
}
const detail = await patchStatusDetail(aiBase, ALL_PATCHES, { surface, dshHome });
const counts = { applied: 0, pending: 0, failed: 0, na: 0, disabled: 0, total: ALL_PATCHES.length };
for (const row of Object.values(detail.status)) {
  counts[row] = (counts[row] ?? 0) + 1;
}
fs.writeFileSync(out, JSON.stringify({ revert, surface, aiBase, dshHome, package: corePath, counts, baseline, applied, status: detail.status }, null, 2) + '\n');
console.log(JSON.stringify({ revert, counts }));
