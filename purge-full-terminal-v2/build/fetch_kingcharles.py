import argparse, hashlib, io, json, pathlib, tarfile, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent


def main() -> None:
    parser = argparse.ArgumentParser(description="Download one upstream dsh-purge reference tree with a per-file sha256 receipt.")
    parser.add_argument("--version", default="1.7.26")
    parser.add_argument("--commit", default="a4e6c518c85876791612ec31b4816d25c0ccd6ae")
    parser.add_argument("--out", default=None, help="destination directory (default vendor-reference/kingcharles-<version>)")
    args = parser.parse_args()

    out = pathlib.Path(args.out) if args.out else ROOT / "vendor-reference" / ("kingcharles-" + args.version)
    commit = args.commit
    url = f"https://codeload.github.com/kingcharleslzy-ai/dsh-purge/tar.gz/{commit}"
    if out.exists():
        raise SystemExit("Destination already exists; inspect before replacing")
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "dshgo-adapter-audit"}), timeout=45) as response:
        data = response.read(32 * 1024 * 1024 + 1)
    if len(data) > 32 * 1024 * 1024:
        raise ValueError("Archive exceeds 32 MiB audit limit")
    rows = []
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        members = archive.getmembers()
        total = 0
        seen_version = None
        for member in members:
            parts = pathlib.PurePosixPath(member.name).parts[1:]
            if not parts:
                continue
            if any(x in (".", "..") for x in parts) or member.name.startswith("/"):
                raise ValueError("Invalid archive path")
            if member.isdir():
                continue
            if not member.isfile():
                raise ValueError("Non-regular archive member")
            total += member.size
            if total > 128 * 1024 * 1024:
                raise ValueError("Expanded audit limit exceeded")
            relative = pathlib.Path(*parts)
            blob = archive.extractfile(member).read()
            if relative.as_posix() == "package.json":
                seen_version = json.loads(blob).get("version")
            target = out / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(blob)
            rows.append({"path": relative.as_posix(), "bytes": len(blob), "sha256": hashlib.sha256(blob).hexdigest()})
    if seen_version != args.version:
        raise SystemExit(f"package.json version {seen_version!r} does not match requested {args.version!r}")
    receipt = {
        "repository": "kingcharleslzy-ai/dsh-purge",
        "commit": commit,
        "version": args.version,
        "archiveSha256": hashlib.sha256(data).hexdigest(),
        "files": rows,
    }
    (out / "SOURCE-RECEIPT.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"destination": str(out), "files": len(rows), "archiveBytes": len(data), "expandedBytes": total, "commit": commit}))


if __name__ == "__main__":
    main()
