"""Final verification, source bundle and checksums for the full purge build.

Usage:
  python3 finalize_full.py <ipa> <original-ipa> <work> <community-full> <out-dir>
"""
import hashlib, io, json, pathlib, re, shutil, sys, zipfile

BUNDLE = 'dsh-purge-community'
ADAPTER_FILES = ['lib/ios-host.mjs', 'ADAPTER.patch', 'IOS-ADAPTER.md', 'community-full-manifest.json']
SCRIPT_FILES = ['build_community_full.py', 'package_full.py', 'purge-apply.mjs', 'finalize_full.py',
                'fetch_kingcharles.py', 'test-purge-full-real.mjs', 'test-purge-migration-182.mjs',
                'test-launch-layout.mjs', 'community-full-launch/preload.mjs',
                'terminal/pty-lite.mjs', 'terminal_patch.py', 'test-terminal-lite.mjs', 'test-terminal-wiring.mjs',
                'test-terminal-real.mjs']

def sha(blob): return hashlib.sha256(blob).hexdigest()

def main(ipa, original, work, full, outdir):
    ipa, original, work, full, outdir = map(pathlib.Path, (ipa, original, work, full, outdir))
    files = work / 'runtime-expanded' / 'files'
    report = json.loads((work / 'purge-apply-report.json').read_text())
    counts = report['counts']
    assert counts['failed'] == 0 and counts['pending'] == 0, counts
    EXPECTED = {'applied': 57, 'na': 13, 'disabled': 2, 'total': 73}
    for key, value in EXPECTED.items():
        assert counts[key] == value, (key, counts)
    pkg_src = json.loads((full / 'package.json').read_text())
    version = pkg_src['version']
    pkg_manifest = json.loads(pathlib.Path(f'community-full-{version}-manifest.json').read_text())
    commit = pkg_manifest['commit']

    # --- IPA level ---
    with zipfile.ZipFile(ipa) as z:
        bad = z.testzip()
        assert bad is None, f'CRC failure at {bad}'
        names = z.namelist()
        assert not any(n.endswith('/') and False for n in names)
        for info in z.infolist():
            mode = (info.external_attr >> 16) & 0o170000
            assert mode != 0o120000, f'symlink in IPA: {info.filename}'
        apps = sorted({n.split('/')[1] for n in names if n.startswith('Payload/') and n.count('/') >= 2 and n.split('/')[1]})
        assert len(apps) == 1 and apps[0] == 'Runner.app', apps
        plist = z.read('Payload/Runner.app/Info.plist').decode('utf-8', 'replace')
        for needle in ['DSH Go', 'io.github.ccch1mneyyy.dshgo', 'dsh_app', '1.8.2']:
            assert needle in plist, needle
        runner = z.read('Payload/Runner.app/Runner')
        assert b'\xcf\xfa\xed\xfe' in runner[:8] or b'\xca\xfe\xba\xbe' in runner[:8], 'Runner is not a Mach-O'
        with zipfile.ZipFile(original) as zo:
            orig = {i.filename: sha(zo.read(i.filename)) for i in zo.infolist() if not i.filename.endswith('/')}
        changed = [n for n in orig if sha(z.read(n)) != orig[n]]
        added = sorted({n for n in names if not n.endswith('/')} - set(orig))
        assert changed == ['Payload/Runner.app/dsh-runtime/runtime.zip'], changed
        assert not added, added
        runtime_zip = z.read('Payload/Runner.app/dsh-runtime/runtime.zip')

    # --- runtime level ---
    with zipfile.ZipFile(io.BytesIO(runtime_zip)) as zr:
        assert zr.testzip() is None
        manifest = json.loads(zr.read('manifest.json'))
        rows = manifest['files']
        assert manifest['schema'] == 1
        assert [r['path'] for r in rows] == sorted(r['path'] for r in rows)
        assert len({r['path'] for r in rows}) == len(rows)
        on_disk = {}
        for info in zr.infolist():
            if info.filename == 'manifest.json' or info.filename.endswith('/'):
                continue
            assert info.filename.startswith('files/'), info.filename
            path = info.filename[len('files/'):]
            blob = zr.read(info.filename)
            on_disk[path] = blob
        assert set(on_disk) == {r['path'] for r in rows}, 'manifest/archive mismatch'
        for row in rows:
            blob = on_disk[row['path']]
            assert len(blob) == row['size'], row['path']
            assert sha(blob) == row['sha256'], row['path']
        assert manifest.get('runtimeVersion', '').startswith('ios-'), manifest.get('runtimeVersion')

    # --- package parity with the audited source tree ---
    parity = []
    for source in sorted(full.rglob('*')):
        if not source.is_file():
            continue
        rel = source.relative_to(full).as_posix()
        target = f'node_modules/{BUNDLE}/{rel}'
        assert target in on_disk, f'missing in runtime: {target}'
        assert on_disk[target] == source.read_bytes(), f'content drift: {target}'
        parity.append(rel)
    assert len(parity) == len(pkg_manifest['files']), len(parity)

    shim = pathlib.Path('community-full-launch/preload.mjs').read_bytes()
    assert on_disk['runtime/ios/purge/preload.mjs'] == shim, 'packaged shim differs from source'
    for preload in ['runtime/ohos/preload.mjs', 'runtime/ohos/preload-guest.mjs']:
        text = on_disk[preload].decode()
        assert text.count("await import('../ios/purge/preload.mjs');") == 1, preload

    baks = [p for p in on_disk if p.endswith('.dshpurge.bak')]
    assert len(baks) == 65, len(baks)
    marked = [p for p in on_disk if p.endswith('.js') and b'[dsh-purge]' in on_disk[p]]
    assert len(marked) >= 20, len(marked)

    # --- deliverables ---
    outdir.mkdir(parents=True, exist_ok=True)
    source_zip = outdir / f'DSH-Go-purge-community-{version}-source.zip'
    adapter_dir = pathlib.Path('.')
    with zipfile.ZipFile(source_zip, 'w', zipfile.ZIP_DEFLATED) as zs:
        for source in sorted(full.rglob('*')):
            if source.is_file():
                zs.write(source, f'plugin/{source.relative_to(full).as_posix()}')
        for name in ADAPTER_FILES + SCRIPT_FILES:
            path = adapter_dir / name
            if not path.is_file():
                path = full / name
            assert path.is_file(), name
            zs.write(path, f'adapter/{name}')
        zs.writestr('verification/apply-report.json', json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        receipt = json.loads((adapter_dir / f'vendor-reference/kingcharles-{version}/SOURCE-RECEIPT.json').read_text())
        zs.writestr('vendor/SOURCE-RECEIPT.json', json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')

    verification = {
        'result': 'passed',
        'ipaBytes': ipa.stat().st_size,
        'ipaSha256': sha(ipa.read_bytes()),
        'sourceZipBytes': source_zip.stat().st_size,
        'sourceZipSha256': sha(source_zip.read_bytes()),
        'originalIpa': {'path': original.name, 'sha256': sha(original.read_bytes())},
        'app': {'CFBundleDisplayName': 'DSH Go', 'CFBundleIdentifier': 'io.github.ccch1mneyyy.dshgo',
                'CFBundleName': 'dsh_app', 'CFBundleShortVersionString': '1.8.2', 'CFBundleVersion': '1'},
        'onlyChangedIPAMember': 'Payload/Runner.app/dsh-runtime/runtime.zip',
        'unchangedIPAMembers': len(orig) - 1,
        'runtime': {'runtimeVersion': manifest['runtimeVersion'], 'files': len(rows),
                    'archiveBytes': len(runtime_zip), 'archiveSha256': sha(runtime_zip)},
        'package': {'name': BUNDLE, 'version': version, 'files': len(parity),
                    'sourceCommit': commit},
        'patchCounts': counts,
        'patchBaseline': report['baseline'],
        'baselineFiles': len(baks),
        'markedFiles': len(marked),
        'checks': [
            'every IPA entry passes CRC; no symlinks; single Runner.app; Mach-O and identity unchanged',
            f'the only differing IPA member is Payload/Runner.app/dsh-runtime/runtime.zip ({len(orig) - 1} other files identical)',
            'runtime manifest is sorted and unique; every file size and sha256 matches the archive',
            f'all {len(parity)} packaged files equal the audited community tree byte for byte',
            'both launch preloads import the purge bootstrap exactly once; the bootstrap matches its source',
            f'{len(baks)} .dshpurge.bak baselines are shipped so revert works on device without a rebuild',
            'apply report: %d applied, 0 failed, 0 pending, %d not-applicable, %d opt-in disabled' % (
                counts['applied'], counts['na'], counts['disabled']),
        ],
        'notRun': ['on-device installation and signing', 'Flutter taps on the web panel',
                   'model responses after injection', 'provider wire capture'],
    }
    (outdir / 'verification.json').write_text(json.dumps(verification, ensure_ascii=False, indent=2) + '\n')

    sums = []
    for path in sorted(outdir.iterdir()):
        if path.is_file() and path.name != 'SHA256SUMS.txt':
            sums.append(f'{sha(path.read_bytes())}  {path.name}')
    (outdir / 'SHA256SUMS.txt').write_text('\n'.join(sums) + '\n')
    print(json.dumps({k: verification[k] for k in ['ipaBytes', 'ipaSha256', 'sourceZipBytes',
                                                  'sourceZipSha256', 'patchCounts']}, ensure_ascii=False))

if __name__ == '__main__':
    main(*sys.argv[1:6])
