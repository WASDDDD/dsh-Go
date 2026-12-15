#!/usr/bin/env python3
"""Rebuild a verified DSH Go IPA with the full dsh-purge-community 1.7.26.

Extracts the original runtime, deploys the upstream package bit-for-bit with the
iOS launch shim, applies the upstream host patch table inside the staged tree,
recomputes every manifest identity, and rewrites only Payload/*/dsh-runtime/runtime.zip.
No signing, GitHub writes, or native-code edits.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import plistlib
import shutil
import struct
import subprocess
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PACKAGE_NAME = 'dsh-purge-community'
PRELOAD_IMPORT = "await import('../ios/purge/preload.mjs');\n"


def digest_file(file: Path) -> str:
    value = hashlib.sha256()
    with file.open('rb') as stream:
        while chunk := stream.read(1024 * 1024):
            value.update(chunk)
    return value.hexdigest()


def composer_module():
    spec = importlib.util.spec_from_file_location(
        'upstream_composer', ROOT / 'reference/runtime/ohos/package/compose-runtime.py')
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


def terminal_patch_module():
    spec = importlib.util.spec_from_file_location(
        'terminal_patch', ROOT / 'terminal_patch.py')
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


def safe_relative(name: str) -> str:
    if name.startswith('/') or '\\' in name or any(part in ('', '.', '..') for part in name.split('/')):
        raise ValueError('Invalid archive path: ' + name)
    return name


def extract_runtime(source: zipfile.ZipFile, info: dict, name: str, staging: Path) -> None:
    composer = composer_module()
    files = staging / 'files'
    manifest = json.loads(source.read('manifest.json'))
    if manifest['schema'] != 1 or not manifest['runtimeVersion'].startswith('ios-'):
        raise ValueError('Expected the genuine iOS runtime manifest')
    if manifest['dshVersion'] != '0.2.2-rc.1' or manifest['nodeVersion'] != '24.22.1':
        raise ValueError('Runtime version changed; review the integration first')
    names = ['manifest.json'] + ['files/' + row['path'] for row in manifest['files']]
    if source.namelist() != names:
        raise ValueError('Original runtime member order/set differs')
    for row in manifest['files']:
        relative = safe_relative(row['path'])
        composer.verify_zip_member(source, source.getinfo('files/' + relative), row)
        target = files / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open('files/' + relative) as reader, target.open('xb') as writer:
            shutil.copyfileobj(reader, writer, 1024 * 1024)


def deploy_package(files: Path, package_dir: Path | None = None) -> list[str]:
    source = package_dir or (ROOT / 'community-full')
    target = files / 'node_modules' / PACKAGE_NAME
    if target.exists():
        raise ValueError(f'{PACKAGE_NAME} is already present; rebuild from the original IPA')
    added = []
    for item in sorted(source.rglob('*')):
        if not item.is_file():
            continue
        relative = item.relative_to(source)
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(item.read_bytes())
        added.append(destination.relative_to(files).as_posix())
    return added


def deploy_preload(files: Path) -> list[str]:
    shim = ROOT / 'community-full-launch' / 'preload.mjs'
    destination = files / 'runtime/ios/purge/preload.mjs'
    if destination.exists():
        raise ValueError('purge preload already present')
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(shim.read_bytes())
    changed = [destination.relative_to(files).as_posix()]
    for relative in ('runtime/ohos/preload.mjs', 'runtime/ohos/preload-guest.mjs'):
        target = files / relative
        if not target.is_file():
            raise ValueError('Expected both iOS preloads: ' + relative)
        text = target.read_text(encoding='utf-8')
        if 'ios/purge/preload.mjs' in text:
            raise ValueError('Preload already patched: ' + relative)
        target.write_text(text.rstrip('\n') + '\n' + PRELOAD_IMPORT, encoding='utf-8')
        changed.append(relative)
    return changed


def apply_host_patches(files: Path, work: Path) -> dict:
    raise SystemExit('Host patching runs through the CLI: use --stage prepare, then run '
                     'node purge-apply.mjs with DSH_HOME/DSH_PURGE_AI_BASE, then --stage finalize.')


def read_apply_report(report_path: Path) -> dict:
    payload = json.loads(report_path.read_text(encoding='utf-8'))
    if payload['counts'].get('failed'):
        raise SystemExit('patch failures: ' + json.dumps(
            {k: v for k, v in payload['status'].items() if v == 'failed'}, ensure_ascii=False))
    return payload


def _unused_apply_host_patches(files: Path, work: Path) -> dict:
    home = work / 'purge-home'
    home.mkdir(parents=True, exist_ok=False)
    report = work / 'purge-apply-report.json'
    env = dict(os.environ)
    env['DSH_HOME'] = str(home)
    env['DSH_PURGE_AI_BASE'] = str(files)
    completed = subprocess.run(
        ['node', str(ROOT / 'purge-apply.mjs'), str(report)],
        cwd=ROOT, env=env, capture_output=True, text=True, timeout=1800)
    if completed.returncode != 0:
        raise SystemExit('apply failed:\n' + completed.stdout + completed.stderr)
    payload = json.loads(report.read_text(encoding='utf-8'))
    if payload['counts'].get('failed'):
        raise SystemExit('patch failures: ' + json.dumps(
            {k: v for k, v in payload['status'].items() if v == 'failed'}, ensure_ascii=False))
    return payload


def rebuild_manifest(files: Path, original: dict, composer) -> tuple[dict, list[str], int]:
    before = {row['path']: row for row in original['files']}
    rows = []
    changed = []
    for path in sorted(files.rglob('*')):
        if not path.is_file():
            continue
        if path.is_symlink():
            raise ValueError('Symlink inside runtime tree: ' + str(path))
        relative = path.relative_to(files).as_posix()
        data_hash = digest_file(path)
        size = path.stat().st_size
        rows.append({'path': relative, 'size': size, 'sha256': data_hash})
        if relative not in before or before[relative]['sha256'] != data_hash or before[relative]['size'] != size:
            changed.append(relative)
    rows.sort(key=lambda row: row['path'])
    if len({row['path'] for row in rows}) != len(rows):
        raise ValueError('Duplicate runtime paths')
    missing = sorted(set(before) - {row['path'] for row in rows})
    if missing:
        raise ValueError('Runtime files missing: ' + ', '.join(missing[:5]))
    manifest = dict(original)
    manifest['files'] = rows
    identity = composer.digest(composer.json_bytes({
        'target': 'ios', 'dsh': manifest['dshVersion'],
        'node': manifest['nodeVersion'], 'files': manifest['files'],
    }))
    manifest['runtimeVersion'] = 'ios-' + identity[:24]
    return manifest, changed, len(rows) - len(changed)


def write_runtime(staging: Path, manifest: dict, destination: Path, composer) -> dict:
    (staging / 'manifest.json').write_bytes(composer.json_bytes(manifest))
    result = composer.write_runtime_archive(staging, destination)
    with zipfile.ZipFile(destination) as check, destination.open('rb') as raw:
        offset = 0
        for info in check.infolist():
            if info.header_offset != offset:
                raise ValueError('Runtime ZIP local-header gap')
            raw.seek(offset)
            header = raw.read(30)
            signature, _, flags, _, _, _, _, _, _, name_length, extra_length = struct.unpack('<IHHHHHIIIHH', header)
            if signature != 0x04034b50 or flags not in (0, 0x800) or extra_length:
                raise ValueError('Runtime ZIP local-header profile differs')
            offset += 30 + name_length + info.compress_size
        if offset != check.start_dir:
            raise ValueError('Runtime ZIP central-directory gap')
        raw.seek(-22, 2)
        if raw.read(4) != b'PK\x05\x06':
            raise ValueError('Runtime ZIP EOCD profile differs')
    return result


def prepare(source_ipa: Path, work: Path, package_dir: Path | None = None) -> dict:
    if work.exists():
        raise ValueError('Work directory already exists; inspect before replacing')
    work.mkdir(parents=True)
    staging = work / 'runtime-expanded'
    staging.mkdir()
    original_runtime = work / 'runtime-original.zip'

    with zipfile.ZipFile(source_ipa) as source:
        members = source.infolist()
        if len(members) != len({entry.filename for entry in members}):
            raise ValueError('Duplicate IPA member')
        plists = [e.filename for e in members if e.filename.startswith('Payload/')
                  and e.filename.count('/') == 2 and e.filename.endswith('.app/Info.plist')]
        if len(plists) != 1:
            raise ValueError('Expected exactly one app')
        info = plistlib.loads(source.read(plists[0]))
        app = plists[0].removesuffix('Info.plist')
        if info.get('CFBundleDisplayName') != 'DSH Go' or info.get('CFBundleName') != 'dsh_app':
            raise ValueError('Wrong app identity; expected the DSH Go Flutter app')
        executable = app + info['CFBundleExecutable']
        with source.open(executable) as reader:
            header = reader.read(8)
        if header[:4] != b'\xcf\xfa\xed\xfe' or struct.unpack('<I', header[4:8])[0] != 0x0100000c:
            raise ValueError('Expected an arm64 Mach-O application')
        runtime_name = app + 'dsh-runtime/runtime.zip'
        with source.open(runtime_name) as reader, original_runtime.open('xb') as writer:
            shutil.copyfileobj(reader, writer, 1024 * 1024)

    with zipfile.ZipFile(original_runtime) as runtime:
        original_manifest = json.loads(runtime.read('manifest.json'))
        extract_runtime(runtime, original_manifest, runtime_name, staging)

    files = staging / 'files'
    package_files = deploy_package(files, package_dir)
    package_json = json.loads((files / 'node_modules' / PACKAGE_NAME / 'package.json').read_text(encoding='utf-8'))
    preload_files = deploy_preload(files)
    terminal_report = terminal_patch_module().install(files)
    meta = {
        'app': {k: info.get(k) for k in ('CFBundleDisplayName', 'CFBundleName', 'CFBundleIdentifier',
                                          'CFBundleShortVersionString', 'CFBundleVersion', 'MinimumOSVersion')},
        'runtimeName': runtime_name,
        'packageFiles': len(package_files),
        'packageVersion': package_json.get('version'),
        'preloadFiles': preload_files,
        'terminal': terminal_report,
        'originalManifest': original_manifest,
    }
    (work / 'prepare.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (work / 'purge-home').mkdir()
    return {'stage': 'prepare', 'work': str(work), 'files': str(files),
            'packageFiles': len(package_files), 'preloadFiles': preload_files,
            'terminal': terminal_report}


def finalize(source_ipa: Path, output_ipa: Path, work: Path, receipt: Path | None, apply_report: Path, package_commit: str | None = None) -> dict:
    if output_ipa.exists():
        raise ValueError('Output already exists; preserved')
    meta = json.loads((work / 'prepare.json').read_text(encoding='utf-8'))
    package_commit = package_commit or meta.get('packageCommit') or 'unknown'
    original_manifest = meta['originalManifest']
    runtime_name = meta['runtimeName']
    staging = work / 'runtime-expanded'
    files = staging / 'files'
    composer = composer_module()
    applied = read_apply_report(apply_report)
    # Re-assert the terminal patch: install() is idempotent, so this heals any
    # backend a later host-patch step rewrote, and raises if the anchor is gone.
    terminal_final = terminal_patch_module().install(files)
    manifest, changed, unchanged = rebuild_manifest(files, original_manifest, composer)
    patched_runtime = work / 'runtime-full.zip'
    if patched_runtime.exists():
        patched_runtime.unlink()
    runtime_result = write_runtime(staging, manifest, patched_runtime, composer)
    original_runtime = work / 'runtime-original.zip'

    output_ipa.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(source_ipa) as source, zipfile.ZipFile(output_ipa, 'x', allowZip64=False) as output:
        for entry in source.infolist():
            if entry.filename == runtime_name:
                with patched_runtime.open('rb') as reader, output.open(entry, 'w') as writer:
                    shutil.copyfileobj(reader, writer, 1024 * 1024)
            else:
                with source.open(entry) as reader, output.open(entry, 'w') as writer:
                    shutil.copyfileobj(reader, writer, 1024 * 1024)

    unchanged_members = 0
    with zipfile.ZipFile(source_ipa) as original, zipfile.ZipFile(output_ipa) as final:
        if final.testzip() is not None:
            raise ValueError('IPA CRC error')
        if original.namelist() != final.namelist():
            raise ValueError('IPA file set changed')
        for entry in final.infolist():
            if entry.filename == runtime_name:
                continue

            def expanded_hash(bundle, name=entry.filename):
                h = hashlib.sha256()
                with bundle.open(name) as stream:
                    while chunk := stream.read(1024 * 1024):
                        h.update(chunk)
                return h.hexdigest()

            if expanded_hash(original) != expanded_hash(final):
                raise ValueError('Original IPA member changed: ' + entry.filename)
            unchanged_members += 1

    provenance = json.loads(receipt.read_text(encoding='utf-8')) if receipt else {}
    report = {
        'sourceRepository': provenance.get('repository', 'ccch1mneyyy/dsh-Go'),
        'sourceCommit': provenance.get('commit', '4fe7b2d28e45b27aba445d7f17bd85a429010f3d'),
        'buildProvenance': provenance,
        'buildMethod': 'upstream native archive + full dsh-purge-community runtime overlay',
        'app': meta['app'],
        'arm64': True,
        'sourceIPASha256': digest_file(source_ipa),
        'ipaSha256': digest_file(output_ipa),
        'ipaBytes': output_ipa.stat().st_size,
        'unchangedIPAMembers': unchanged_members,
        'onlyChangedIPAMember': runtime_name,
        'crcPassed': True,
        'purge': {
            'package': PACKAGE_NAME,
            'version': meta.get('packageVersion'),
            'commit': package_commit,
            'packageFiles': meta['packageFiles'],
            'preloadFiles': meta['preloadFiles'],
        },
        'terminal': terminal_final,
        'patchCounts': applied['counts'],
        'patchBaseline': applied.get('baseline'),
        'patchStatus': applied['status'],
        'runtime': {
            'runtimeVersion': manifest['runtimeVersion'],
            'files': len(manifest['files']),
            'changedFiles': changed,
            'unchangedFiles': unchanged,
            **runtime_result,
        },
        'onDeviceLaunchTest': 'NOT_RUN',
    }
    (output_ipa.parent / 'verification.json').write_bytes(composer.json_bytes(report))
    (output_ipa.parent / 'SHA256SUMS.txt').write_text(report['ipaSha256'] + '  ' + output_ipa.name + '\n')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('work', type=Path)
    parser.add_argument('--stage', choices=['prepare', 'finalize'], required=True)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--receipt', type=Path)
    parser.add_argument('--apply-report', type=Path)
    parser.add_argument('--package-dir', type=Path, help='adapted package tree (default community-full)')
    parser.add_argument('--package-commit', help='upstream commit recorded in the delivery report')
    args = parser.parse_args()
    if args.stage == 'prepare':
        result = prepare(args.source.resolve(strict=True), args.work.absolute(),
                         args.package_dir.resolve(strict=True) if args.package_dir else None)
        if args.package_commit:
            meta_path = args.work.absolute() / 'prepare.json'
            meta = json.loads(meta_path.read_text(encoding='utf-8'))
            meta['packageCommit'] = args.package_commit
            meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    else:
        if not args.output or not args.apply_report:
            raise SystemExit('finalize needs --output and --apply-report')
        result = finalize(args.source.resolve(strict=True), args.output.absolute(), args.work.absolute(),
                          args.receipt.resolve(strict=True) if args.receipt else None,
                          args.apply_report.resolve(strict=True), args.package_commit)
    print(json.dumps({k: v for k, v in result.items() if k != 'patchStatus'}, ensure_ascii=False, indent=2)[:3000])
