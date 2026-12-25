#!/usr/bin/env python3
"""Builds the embedded Ubuntu 24.04 rootfs for OpenCode Studio Android (arm64 or x86_64).

Inputs (in order of preference):
  - Ubuntu base tarball in runtime/.cache (downloaded with pinned SHA-256 if missing)
  - Node 24 binary from /opt/node/bin/node (or NODE_BIN) / pinned download
  - OpenCode 2 binary from OPENCODE_BIN, the dev checkout, or the pinned GitHub release
  - git, openssl, ripgrep from the Ubuntu 24.04 build host (copied with their libraries)

Outputs:
  app/src/main/assets/runtime/rootfs-<arch>.tar.xz
  app/src/main/assets/runtime/manifest.json
  app/src/main/assets/runtime/proot/{proot,loader,libtalloc.so.2,libandroid-shmem.so}
  app/src/main/jniLibs/<abi>/*.so
"""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ANDROID = HERE.parent
PROJECT = ANDROID.parent
APP = ANDROID / "app"
ASSETS = APP / "src" / "main" / "assets" / "runtime"
CACHE = HERE / ".cache"
WORK = HERE / ".rootfs-work"
ROOTFS = WORK / "rootfs"
NODE_VERSION = "24.22.3"
OPENCODE_VERSION = "2.6.7"
OPENCODE_URL = "https://github.com/anomalyco/opencode/releases/download/v2.6.7/"
STUDIO_FILES = ["dist", "src/server", "src/shared", "bin", "package.json"]

ARCHES = {
    "arm64": {
        "abi": "arm64-v8a",
        "machine": ("aarch64", "arm64"),
        "ubuntu": "ubuntu-base-24.04.5-base-arm64.tar.gz",
        "ubuntu_sha": "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2",
        "node_tar": "node-v24.22.3-linux-arm64.tar.xz",
        "node_sha": "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c",
        "opencode_tar": "opencode-linux-arm64.tar.gz",
        "rootfs": "rootfs-arm64.tar.xz",
    },
    "x86_64": {
        "abi": "x86_64",
        "machine": ("x86_64", "amd64"),
        "ubuntu": "ubuntu-base-24.04.5-base-amd64.tar.gz",
        "ubuntu_sha": "e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86",
        "node_tar": "node-v24.22.3-linux-x64.tar.xz",
        "node_sha": "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb",
        "opencode_tar": "opencode-linux-x64.tar.gz",
        "rootfs": "rootfs-x86_64.tar.xz",
    },
}

ABI = ""
JNI = APP / "src" / "main" / "jniLibs" / "arm64-v8a"
OUT_TAR = ASSETS / "rootfs-arm64.tar.xz"
UBUNTU_BASE = ""
UBUNTU_SHA = ""
UBUNTU_URLS = []
NODE_TAR = ""
NODE_SHA = ""
NODE_URLS = []
OPENCODE_TAR = ""
PROOT_SOURCES = []


def configure_arch(arch):
    global ABI, JNI, OUT_TAR, UBUNTU_BASE, UBUNTU_SHA, UBUNTU_URLS, NODE_TAR, NODE_SHA, NODE_URLS, OPENCODE_TAR, PROOT_SOURCES
    cfg = ARCHES[arch]
    machine = platform.machine().lower()
    if machine not in cfg["machine"]:
        raise RuntimeError("--arch " + arch + " must be built on a matching host (expected " + "/".join(cfg["machine"]) + ", got " + machine + ")")
    ABI = cfg["abi"]
    JNI = APP / "src" / "main" / "jniLibs" / ABI
    OUT_TAR = ASSETS / cfg["rootfs"]
    UBUNTU_BASE = cfg["ubuntu"]
    UBUNTU_SHA = cfg["ubuntu_sha"]
    UBUNTU_URLS = [
        "https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/" + UBUNTU_BASE,
        "https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/ubuntu-base/releases/24.04/release/" + UBUNTU_BASE,
    ]
    NODE_TAR = cfg["node_tar"]
    NODE_SHA = cfg["node_sha"]
    NODE_URLS = [
        "https://npmmirror.com/mirrors/node/v" + NODE_VERSION + "/" + NODE_TAR,
        "https://nodejs.org/dist/v" + NODE_VERSION + "/" + NODE_TAR,
    ]
    OPENCODE_TAR = cfg["opencode_tar"]
    PROOT_SOURCES = [
        HERE / "prebuilt" / ABI,
        HERE / "prebuilt",
        Path("/root/workspace/freehand-android/runtime/out/android"),
    ]


def log(message):
    print("[runtime] " + message, flush=True)


def sha256_file(path, chunk=1024 * 1024):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            block = handle.read(chunk)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def download(urls, destination, expected_sha=None):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        if not expected_sha or sha256_file(destination) == expected_sha:
            return destination
        destination.unlink()
    last = None
    for url in urls:
        try:
            log("download " + url)
            tmp = destination.with_suffix(destination.suffix + ".part")
            req = urllib.request.Request(url, headers={"User-Agent": "opencode-studio-android-build"})
            with urllib.request.urlopen(req, timeout=120) as source, open(tmp, "wb") as target:
                shutil.copyfileobj(source, target, 1024 * 1024)
            if expected_sha and sha256_file(tmp) != expected_sha:
                tmp.unlink()
                raise RuntimeError("checksum mismatch for " + url)
            tmp.replace(destination)
            return destination
        except Exception as error:  # noqa: BLE001
            last = error
            log("download failed: " + str(error))
    raise RuntimeError("Could not download " + destination.name + ": " + str(last))


def ensure_base():
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / UBUNTU_BASE
    return download(UBUNTU_URLS, target, UBUNTU_SHA)


def copy_libs(binary, rootfs, seen):
    try:
        output = subprocess.run(["ldd", str(binary)], capture_output=True, text=True, timeout=20).stdout
    except Exception:  # noqa: BLE001
        return
    for line in output.splitlines():
        parts = line.strip().split()
        path = None
        if "=>" in parts:
            index = parts.index("=>")
            if index + 1 < len(parts) and parts[index + 1].startswith("/"):
                path = parts[index + 1]
        elif parts and parts[0].startswith("/"):
            path = parts[0]
        if not path or path in seen:
            continue
        seen.add(path)
        source = Path(path)
        try:
            real = source.resolve()
        except Exception:  # noqa: BLE001
            continue
        if not real.is_file():
            continue
        # Libraries under /lib live in /usr/lib on merged-usr Ubuntu.
        rel = path.lstrip("/")
        if rel.startswith("lib/"):
            rel = "usr/" + rel
        dest = rootfs / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            shutil.copy2(real, dest)
            os.chmod(dest, 0o755 if os.access(real, os.X_OK) else 0o644)


def copy_binary(source, rootfs, dest_rel, seen):
    source = Path(source)
    if not source.is_file():
        raise RuntimeError("Missing binary: " + str(source))
    dest = rootfs / dest_rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, dest)
    os.chmod(dest, 0o755)
    copy_libs(source, rootfs, seen)
    return dest


def copy_elf_tree(source_dir, rootfs, dest_rel, seen):
    src = Path(source_dir)
    dest = rootfs / dest_rel
    if not src.is_dir():
        raise RuntimeError("Missing directory: " + str(src))
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, dest, symlinks=True, dirs_exist_ok=True)
    for child in src.iterdir():
        if child.is_file() and not child.is_symlink():
            try:
                magic = child.read_bytes()[:4]
            except Exception:  # noqa: BLE001
                continue
            if magic == b"\x7fELF":
                try:
                    os.chmod(rootfs / dest_rel / child.name, 0o755)
                except Exception:  # noqa: BLE001
                    pass
                copy_libs(child, rootfs, seen)


def copy_tree(src, dest):
    src = Path(src)
    dest = Path(dest)
    if src.is_dir():
        shutil.copytree(src, dest, symlinks=True, dirs_exist_ok=True)
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)


def extract_rootfs(base_tar):
    if ROOTFS.exists():
        shutil.rmtree(ROOTFS)
    ROOTFS.mkdir(parents=True)
    log("extract Ubuntu base")
    with tarfile.open(base_tar, "r:gz") as tar:
        tar.extractall(ROOTFS, filter="fully_trusted")


def add_node(rootfs, seen, node_source):
    if node_source:
        candidate = Path(node_source)
    else:
        candidate = Path("/opt/node/bin/node")
        node_ok = False
        try:
            node_ok = candidate.is_file() and NODE_VERSION in subprocess.run([str(candidate), "--version"], capture_output=True, text=True).stdout
        except OSError:
            node_ok = False
        if not node_ok:
            tar_path = download(NODE_URLS, CACHE / NODE_TAR, NODE_SHA)
            extract = CACHE / "node-extract"
            if extract.exists():
                shutil.rmtree(extract)
            extract.mkdir(parents=True)
            with tarfile.open(tar_path, "r:xz") as tar:
                tar.extractall(extract, filter="fully_trusted")
            candidate = next(extract.glob("node-*/bin/node"))
    version = subprocess.run([str(candidate), "--version"], capture_output=True, text=True).stdout.strip()
    copy_binary(candidate, rootfs, "opt/node/bin/node", seen)
    log("node " + version)
    return version


def add_opencode(rootfs, seen, opencode_source):
    candidates = []
    if opencode_source:
        candidates.append(Path(opencode_source))
    if os.environ.get("OPENCODE_BIN"):
        candidates.append(Path(os.environ["OPENCODE_BIN"]))
    candidates.append(Path("/root/workspace/.research/opencode-2.6.7/opencode"))
    candidates.append(Path("/root/workspace/.research/opencode-api/opencode"))
    source = None
    for path in candidates:
        try:
            if not path.is_file():
                continue
        except OSError:
            continue
        try:
            output = subprocess.run([str(path), "--version"], capture_output=True, text=True, timeout=20).stdout
        except Exception:  # noqa: BLE001
            continue
        if OPENCODE_VERSION in output:
            source = path
            break
    if source is None:
        tar_path = download([OPENCODE_URL + OPENCODE_TAR], CACHE / OPENCODE_TAR)
        sums_path = download([OPENCODE_URL + "SHA256SUMS"], CACHE / "opencode-SHA256SUMS")
        expected = None
        for line in sums_path.read_text().splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[-1].lstrip("*") == OPENCODE_TAR:
                expected = parts[0].lower()
        if not expected or sha256_file(tar_path) != expected:
            raise RuntimeError("OpenCode release checksum verification failed")
        extract = CACHE / "opencode-extract"
        if extract.exists():
            shutil.rmtree(extract)
        extract.mkdir(parents=True)
        with tarfile.open(tar_path, "r:gz") as tar:
            tar.extractall(extract, filter="fully_trusted")
        source = next(path for path in extract.rglob("opencode") if path.is_file())
    version_output = subprocess.run([str(source), "--version"], capture_output=True, text=True, timeout=20).stdout.strip()
    if OPENCODE_VERSION not in version_output:
        raise RuntimeError("Expected OpenCode " + OPENCODE_VERSION + ", got: " + version_output)
    copy_binary(source, rootfs, "opt/opencode/opencode", seen)
    wrapper = rootfs / "usr/local/bin/opencode"
    wrapper.parent.mkdir(parents=True, exist_ok=True)
    wrapper.write_text('#!/bin/sh\nexec /opt/opencode/opencode "$@"\n')
    os.chmod(wrapper, 0o755)
    log(version_output)
    return version_output.replace("opencode ", "").strip()


def add_system_tools(rootfs, seen):
    for binary, dest in [("/usr/bin/git", "usr/bin/git"), ("/usr/bin/openssl", "usr/bin/openssl"), ("/usr/bin/rg", "usr/bin/rg")]:
        if not Path(binary).is_file():
            raise RuntimeError("Build host is missing " + binary + " (install git, openssl, ripgrep)")
        copy_binary(binary, rootfs, dest, seen)
    copy_tree("/usr/lib/git-core", rootfs / "usr/lib/git-core")
    for child in Path("/usr/lib/git-core").iterdir():
        if child.is_file() and not child.is_symlink():
            try:
                if child.read_bytes()[:4] == b"\x7fELF":
                    os.chmod(rootfs / "usr/lib/git-core" / child.name, 0o755)
                    copy_libs(child, rootfs, seen)
            except Exception:  # noqa: BLE001
                pass
    copy_tree("/usr/share/git-core", rootfs / "usr/share/git-core")
    for src, dest in [("/etc/ssl/openssl.cnf", "etc/ssl/openssl.cnf"), ("/etc/ssl/openssl.cnf", "usr/lib/ssl/openssl.cnf"), ("/etc/ssl/certs", "etc/ssl/certs")]:
        source = Path(src)
        if not source.exists():
            continue
        target = rootfs / dest
        if source.is_dir():
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(source, target, symlinks=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    if Path("/usr/share/zoneinfo").is_dir():
        copy_tree("/usr/share/zoneinfo", rootfs / "usr/share/zoneinfo")
        (rootfs / "etc/localtime").parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2("/usr/share/zoneinfo/UTC", rootfs / "etc/localtime")


def add_studio(rootfs):
    target = rootfs / "opt/opencode-studio"
    target.mkdir(parents=True, exist_ok=True)
    for name in STUDIO_FILES:
        source = PROJECT / name
        if not source.exists():
            raise RuntimeError("Missing Studio build input: " + str(source))
        copy_tree(source, target / name)
    if not (target / "dist/index.html").is_file():
        raise RuntimeError("Run npm run build before building the Android runtime")
    (target / "VERSION").write_text("0.1.0\n")


def add_renameat_shim(rootfs):
    if ABI != "x86_64":
        return
    cc = shutil.which("cc") or shutil.which("gcc")
    if not cc:
        raise RuntimeError("A C compiler is required for the x86_64 renameat shim")
    dest = rootfs / "opt/opencode-studio/lib/librenameat.so"
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([cc, "-shared", "-fPIC", "-O2", "-Wall", "-Werror", "-Wl,-soname,librenameat.so",
                    "-o", str(dest), str(HERE / "renameat-shim.c")], check=True)
    log("renameat shim built for x86_64")


def prepare_runtime_dirs(rootfs):
    for directory in ["root", "root/workspace", "tmp", "tmp/opencode", "opt/opencode-studio", "usr/local/bin", "usr/local/sbin"]:
        path = rootfs / directory
        path.mkdir(parents=True, exist_ok=True)
    os.chmod(rootfs / "tmp", 0o1777)
    os.chmod(rootfs / "tmp/opencode", 0o777)
    resolv = rootfs / "etc/resolv.conf"
    resolv.parent.mkdir(parents=True, exist_ok=True)
    if resolv.exists() or resolv.is_symlink():
        resolv.unlink()
    resolv.write_text("nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:2 attempts:2\n")
    os.chmod(resolv, 0o644)


def copy_proot():
    def patch_elf(path, soname=False):
        data = path.read_bytes()
        old_runpath = b"/data/data/com.termux/files/usr/lib\x00"
        if old_runpath in data:
            data = data.replace(old_runpath, b"$ORIGIN" + b"\x00" * (len(old_runpath) - len(b"$ORIGIN")))
        if soname:
            data = data.replace(b"libtalloc.so.2\x00", b"libtalloc.so\x00\x00\x00")
        path.write_bytes(data)

    source = next((path for path in PROOT_SOURCES if (path / "assets/runtime/proot/proot").is_file()), None)
    if source is None:
        raise RuntimeError("PRoot binaries not found for " + ABI + " in android/runtime/prebuilt/" + ABI)
    ASSETS.mkdir(parents=True, exist_ok=True)
    target = ASSETS / "proot"
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)
    for name in ["proot", "loader", "libtalloc.so.2", "libandroid-shmem.so"]:
        shutil.copy2(source / "assets/runtime/proot" / name, target / name)
        os.chmod(target / name, 0o755)
        if name in ("proot", "loader"):
            patch_elf(target / name)
    JNI.mkdir(parents=True, exist_ok=True)
    for file in (source / "jniLibs" / ABI).glob("*.so"):
        if file.name == "libtermux-exec.so":
            continue
        shutil.copy2(file, JNI / file.name)
        os.chmod(JNI / file.name, 0o755)
        patch_elf(JNI / file.name, soname=file.name in ("libproot.so", "libtalloc.so"))
    log("PRoot binaries copied from " + str(source))


def write_tar_xz(rootfs, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp = destination.with_suffix(destination.suffix + ".part")

    def reset(info):
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        info.mtime = 1767225600
        if info.isdir():
            info.mode = (info.mode | 0o700) & 0o7777
        return info

    log("compress rootfs (xz -6)...")
    started = time.time()
    with tarfile.open(tmp, "w:xz", preset=6) as tar:
        for entry in sorted(rootfs.iterdir(), key=lambda item: item.name):
            tar.add(entry, arcname=entry.name, recursive=True, filter=reset)
    tmp.replace(destination)
    log("rootfs %.1f MB in %.0fs" % (destination.stat().st_size / 1e6, time.time() - started))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=sorted(ARCHES), default="arm64", help="Embedded guest architecture (default arm64; use x86_64 for the Android emulator)")
    parser.add_argument("--node", default="", help="Node 24 binary (default /opt/node/bin/node)")
    parser.add_argument("--opencode", default="", help="OpenCode 2 binary")
    parser.add_argument("--skip-compress", action="store_true")
    args = parser.parse_args()
    configure_arch(args.arch)
    started = time.time()
    WORK.mkdir(parents=True, exist_ok=True)
    base = ensure_base()
    extract_rootfs(base)
    seen = set()
    node_version = add_node(ROOTFS, seen, args.node)
    opencode_version = add_opencode(ROOTFS, seen, args.opencode)
    add_system_tools(ROOTFS, seen)
    add_studio(ROOTFS)
    add_renameat_shim(ROOTFS)
    prepare_runtime_dirs(ROOTFS)
    copy_proot()
    ASSETS.mkdir(parents=True, exist_ok=True)
    if not args.skip_compress:
        write_tar_xz(ROOTFS, OUT_TAR)
    manifest = {
        "schema": 1,
        "abi": ABI,
        "builtAt": int(time.time()),
        "ubuntu": "24.04.5",
        "node": node_version,
        "opencode": opencode_version,
        "studio": "0.1.0",
        "renameatShim": ABI == "x86_64",
        "rootfs": {
            "asset": "runtime/" + OUT_TAR.name,
            "bytes": OUT_TAR.stat().st_size if OUT_TAR.exists() else 0,
            "sha256": sha256_file(OUT_TAR) if OUT_TAR.exists() else "",
        },
        "launch": {
            "node": "/opt/node/bin/node",
            "studio": "/opt/opencode-studio/bin/opencode-studio.mjs",
            "workdir": "/root/workspace",
        },
        "proot": "termux 5.1.107.105 (see runtime/proot)",
    }
    manifest_path = ASSETS / "manifest.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    log("done in %.0fs; rootfs=%s" % (time.time() - started, manifest["rootfs"]["sha256"][:16]))
    log("manifest: " + str(manifest_path))


if __name__ == "__main__":
    main()
