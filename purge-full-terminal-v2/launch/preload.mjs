// iOS launch shim for dsh-purge-community.
//
// Runs in the app's product launch (before CLI profile composition), points the
// plugin at the engine that ships inside the app bundle, and registers upstream's
// own bundle patch. It never applies host patches, restarts anything, or edits
// prompt-inject.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const BUNDLE = 'dsh-purge-community';
export const LEGACY_BUNDLES = ['dsh-go-ios-armor'];
export const MARKER = '.dsh-purge-v5.json';
export const BACKUP = '.dsh-purge-before-v5';
const LEGACY_INSERT_IDS = new Set([...LEGACY_BUNDLES, BUNDLE]);

export function resolveRuntime(env = process.env) {
  const candidates = [];
  if (env.DSH_PURGE_RUNTIME) candidates.push(path.normalize(env.DSH_PURGE_RUNTIME));
  const ai = env.DSH_PURGE_AI_BASE;
  const marker = `${path.sep}node_modules${path.sep}@deepseek-ai`;
  if (ai && ai.endsWith(marker)) candidates.push(ai.slice(0, -marker.length));
  // On device the runtime tree is unpacked under dsh-runtime/tree, so the shim at
  // tree/runtime/ios/purge must climb three levels, not two. Search ancestors
  // instead of hard-coding a depth.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'node_modules', BUNDLE, 'cordis.patch.yml'))) return candidate;
  }
  return candidates[0] ?? path.dirname(fileURLToPath(import.meta.url));
}

export function atomicJSON(file, value) {
  const temp = `${file}.purge-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function writeAtomicText(file, text) {
  const temp = `${file}.purge-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// A later --patch insert is read-only in the config editor, so the launch shim
// removes our own inserts and lets the profile bundle own the entries.
function stripOwnInserts(entries) {
  return entries.flatMap((row) => {
    if (!Array.isArray(row.insert)) return [row];
    const insert = row.insert.filter((item) => !LEGACY_INSERT_IDS.has(item.id));
    return insert.length ? [{ ...row, insert }] : [];
  });
}

function isSymlink(file) {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

// The loader resolves bundle specifiers from the profile directory, not from the
// runtime tree, so a "link:" dependency alone is not importable (v5 shipped that
// bug: ERR_MODULE_NOT_FOUND for dsh-purge-community). Keep a profile node_modules
// entry pointing at the shipped copy; idempotent, and it repairs older installs
// because it runs before the marker check.
export function ensureProfileLink(profileDir, packageDir) {
  const modules = path.join(profileDir, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  const target = path.join(modules, BUNDLE);
  const desired = fs.realpathSync(packageDir);
  let status = 'created';
  if (fs.existsSync(target) || isSymlink(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      let current = null;
      try { current = fs.realpathSync(target); } catch { current = null; }
      if (current === desired) status = 'kept';
      else { fs.unlinkSync(target); status = 'replaced'; }
    } else if (stat.isDirectory()) {
      const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
      if (manifest.name !== BUNDLE) throw new Error('PURGE_LINK_CONFLICT: ' + target);
      status = 'existing';
    } else {
      throw new Error('PURGE_LINK_CONFLICT: ' + target);
    }
  }
  if (status === 'created' || status === 'replaced') fs.symlinkSync(desired, target, 'dir');
  return { path: target, status };
}

export async function installLaunchPatch(argv = process.argv, pluginURL = new URL('../../../index.mjs', import.meta.url)) {
  if (!argv.includes('web')) return { installed: false, reason: 'not-product-web' };
  const patches = argv.flatMap((arg, index) => arg === '--patch' && path.isAbsolute(argv[index + 1] ?? '') &&
    path.basename(argv[index + 1]) === 'ios-host.patch.json' ? [argv[index + 1]] : []);
  if (patches.length !== 1) return { installed: false, reason: patches.length ? 'ambiguous-patch' : 'no-ios-host-patch' };
  const patch = patches[0];
  const home = path.dirname(patch);
  const runtime = resolveRuntime();
  const packageDir = path.join(runtime, 'node_modules', BUNDLE);
  if (!fs.existsSync(path.join(packageDir, 'cordis.patch.yml'))) {
    // Never brick the engine over a missing plugin payload; the user can reinstall.
    console.error(`[dsh-go-purge] ${BUNDLE} not found under ${runtime}/node_modules; engine starts without it`);
    return { installed: false, reason: 'package-missing', runtime, packageDir };
  }

  const entries = JSON.parse(fs.readFileSync(patch, 'utf8'));
  if (!Array.isArray(entries)) throw new Error('PURGE_PATCH_FORMAT');
  const cleaned = stripOwnInserts(entries);
  if (JSON.stringify(cleaned) !== JSON.stringify(entries)) atomicJSON(patch, cleaned);

  process.env.DSH_PURGE_IOS = '1';
  process.env.DSH_PURGE_AI_BASE = runtime;

  const { loadProfile, readProfileManifest } = await import('@deepseek-ai/dsh-app-boot');
  const anchor = path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json');
  const index = argv.indexOf('--profile');
  const profileName = index >= 0 ? argv[index + 1] : 'web';
  const profile = loadProfile('dsh', profileName, anchor, home);
  const manifest = readProfileManifest('dsh', profile.dir);
  const marker = path.join(profile.dir, MARKER);
  const migration = !fs.existsSync(marker);

  if (migration) {
    const backup = path.join(profile.dir, BACKUP);
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    for (const name of ['package.json', 'cordis.patch.yml']) {
      const source = path.join(profile.dir, name);
      const destination = path.join(backup, name);
      if (fs.existsSync(source) && !fs.existsSync(destination)) {
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
      }
    }
  }

  const source = 'link:' + packageDir;
  const dependencies = { ...manifest.dependencies };
  let changed = false;
  for (const legacy of LEGACY_BUNDLES) {
    if (dependencies[legacy]) { delete dependencies[legacy]; changed = true; }
  }
  if (dependencies[BUNDLE] && !String(dependencies[BUNDLE]).startsWith('link:')) {
    throw new Error('PURGE_EXISTING_DEPENDENCY_CONFLICT');
  }
  if (dependencies[BUNDLE] !== source) { dependencies[BUNDLE] = source; changed = true; }

  const current = manifest.dsh?.profile?.bundles ?? [];
  let bundles = current.filter((name) => !LEGACY_BUNDLES.includes(name));
  if (bundles.length !== current.length) changed = true;
  // First install selects the bundle; a later intentional deselection is respected.
  if (migration && !bundles.includes(BUNDLE)) { bundles = [...bundles, BUNDLE]; changed = true; }

  if (changed) {
    const next = {
      ...manifest,
      dependencies,
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } },
    };
    atomicJSON(path.join(profile.dir, 'package.json'), next);
  }

  const link = ensureProfileLink(profile.dir, packageDir);
  for (const legacy of LEGACY_BUNDLES) {
    const stale = path.join(profile.dir, 'node_modules', legacy);
    if (isSymlink(stale)) fs.unlinkSync(stale);
  }

  const loaded = loadProfile('dsh', profileName, anchor, home);
  const skipped = loaded.skippedBundles.find((row) => row.packageName === BUNDLE);
  if (skipped) throw new Error('PURGE_BUNDLE_LOAD_FAILED: ' + skipped.reason);
  if (migration) atomicJSON(marker, { version: 5, profile: profileName });
  return { installed: bundles.includes(BUNDLE), profile: profileName, patch, source, runtime, link };
}

if (process.argv.includes('web')) try {
  await installLaunchPatch();
} catch (error) {
  console.error('[dsh-go-purge] launch bootstrap skipped:', error?.message ?? error);
}
