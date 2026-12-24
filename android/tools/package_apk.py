#!/usr/bin/env python3
"""Adds dex, assets and native libraries to an aapt2-linked APK and writes a deterministic ZIP."""
import argparse
import os
import shutil
import stat
import sys
import zipfile


def add_file(archive, path, arcname, stored=False, mode=0o644):
    info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED
    info.external_attr = (mode & 0xFFFF) << 16
    info.file_size = os.path.getsize(path)
    with open(path, "rb") as source, archive.open(info, "w", force_zip64=info.file_size > 0x7FFFFFFF) as target:
        shutil.copyfileobj(source, target, 1024 * 1024)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--dex", required=True)
    parser.add_argument("--assets", required=True)
    parser.add_argument("--jni", default="")
    args = parser.parse_args()

    shutil.copyfile(args.base, args.out)
    count = 0
    with zipfile.ZipFile(args.out, "a", allowZip64=True) as archive:
        existing = set(archive.namelist())
        def add(path, arcname, stored=False, mode=0o644):
            nonlocal count
            if arcname in existing:
                raise SystemExit("duplicate APK entry: " + arcname)
            add_file(archive, path, arcname, stored=stored, mode=mode)
            existing.add(arcname)
            count += 1
        add(args.dex, "classes.dex", stored=False)
        if os.path.isdir(args.assets):
            for root, dirs, files in os.walk(args.assets):
                dirs.sort()
                for name in sorted(files):
                    full = os.path.join(root, name)
                    rel = os.path.relpath(full, args.assets).replace(os.sep, "/")
                    stored = rel.endswith(".xz")
                    add(full, "assets/" + rel, stored=stored)
        if args.jni and os.path.isdir(args.jni):
            for root, dirs, files in os.walk(args.jni):
                dirs.sort()
                for name in sorted(files):
                    if not name.endswith(".so"):
                        continue
                    full = os.path.join(root, name)
                    rel = os.path.relpath(full, args.jni).replace(os.sep, "/")
                    add(full, "lib/" + rel, stored=True, mode=0o755)
    print("[apk] added %d entries; %s (%.1f MB)" % (count, args.out, os.path.getsize(args.out) / 1e6))


if __name__ == "__main__":
    main()
