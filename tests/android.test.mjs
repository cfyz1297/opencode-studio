import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const android = path.join(root, "android")
const runtimeAssets = path.join(android, "app/src/main/assets/runtime")
const manifestPath = path.join(runtimeAssets, "manifest.json")
const expectedAbi = process.env.ANDROID_ABI || "arm64-v8a"
const archLabel = expectedAbi.startsWith("arm64") ? "arm64" : expectedAbi.startsWith("armeabi") ? "arm" : expectedAbi
const rootfsName = "rootfs-" + archLabel + ".tar.xz"
const rootfsPath = path.join(runtimeAssets, rootfsName)
const apkPath = path.join(root, "release", "opencode-studio-0.1.0-android-" + archLabel + ".apk")
const hasRuntime = fs.existsSync(manifestPath) && fs.existsSync(rootfsPath)
const hasPython = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0
const runtimeSkip = !hasRuntime ? "Android runtime assets are not built (run python3 android/runtime/build-runtime.py)" : false
const pythonSkip = !hasPython ? "python3 is required for archive inspection" : runtimeSkip

function python(script, args) {
  const result = spawnSync("python3", ["-c", script, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test("Android project has the expected manifest, sources and build scripts", () => {
  const manifest = fs.readFileSync(path.join(android, "app/src/main/AndroidManifest.xml"), "utf8")
  assert.match(manifest, /package="io\.github\.cfyz1297\.opencodestudio"/)
  assert.match(manifest, /android:versionName="0\.1\.0"/)
  assert.match(manifest, /android:minSdkVersion="26"/)
  assert.match(manifest, /android:targetSdkVersion="28"/)
  assert.match(manifest, /android:name="\.StudioService"[^>]*android:exported="false"|android:exported="false"[^>]*android:name="\.StudioService"/)
  assert.match(manifest, /android:name="\.MainActivity"[^>]*android:exported="true"|android:exported="true"[^>]*android:name="\.MainActivity"/)
  assert.match(manifest, /android:usesCleartextTraffic="true"/)
  for (const name of ["MainActivity.java", "StudioService.java", "RuntimeInstaller.java"]) {
    assert.ok(fs.existsSync(path.join(android, "app/src/main/java/io/github/cfyz1297/opencodestudio", name)), name)
  }
  const installer = fs.readFileSync(path.join(android, "app/src/main/java/io/github/cfyz1297/opencodestudio/RuntimeInstaller.java"), "utf8")
  assert.match(installer, /sha256/i, "rootfs integrity check")
  assert.match(installer, /XZInputStream/)
  assert.match(installer, /TarArchiveInputStream/)
  const activity = fs.readFileSync(path.join(android, "app/src/main/java/io/github/cfyz1297/opencodestudio/MainActivity.java"), "utf8")
  assert.match(activity, /addJavascriptInterface\(new Bridge\(\), "OpenCodeStudioAndroid"\)/)
  assert.match(activity, /onShowFileChooser/)
  assert.match(activity, /public void setTheme\(String background, boolean light\)/)
  const service = fs.readFileSync(path.join(android, "app/src/main/java/io/github/cfyz1297/opencodestudio/StudioService.java"), "utf8")
  assert.ok(fs.existsSync(path.join(android, "runtime/renameat-shim.c")), "x86_64 renameat shim source")
  assert.match(service, /LD_PRELOAD=\/opt\/opencode-studio\/lib\/librenameat\.so/)
  assert.match(service, /--link2symlink/)
  assert.match(service, /opencode-studio\.mjs/)
  assert.match(service, /"--replace"/)
  assert.match(service, /monitorCheck/)
  assert.match(service, /errorDetails/)
  assert.match(activity, /onJsConfirm/)
  assert.match(activity, /onJsPrompt/)
  assert.match(activity, /public void copyText\(String text\)/)
  assert.match(activity, /public String getClipboardText\(\)/)
  assert.match(activity, /public void openExternal\(String url\)/)
  assert.match(activity, /onPageFinished/)
  assert.match(activity, /isStudioOrigin/)
  assert.match(activity, /isExternalUrlAllowed/)
  assert.match(activity, /handleUrl\(String url, boolean mainFrame\)/)
  assert.match(activity, /evaluateJavascript\(js/)
  assert.match(activity, /setWebContentsDebuggingEnabled\(true\)/)
  assert.match(service, /tryStartOnPort/)
  assert.match(service, /prefs\.getInt\("port", 0\)/)
  assert.match(service, /portOccupied/)
  assert.match(service, /verifiedHostToken/)
  assert.match(service, /x-ocstudio-challenge/)
  assert.match(service, /HmacSHA256/)
  assert.match(service, /"--child"/)
  assert.match(installer, /INSTALL_LOCK/)
  assert.match(installer, /cleanupStaleStaging/)
  assert.match(installer, /walkFileTree/)
  const build = fs.readFileSync(path.join(android, "build-apk.sh"), "utf8")
  for (const jar of ["commons-compress-1.27.1.jar", "commons-io-2.16.1.jar", "commons-lang3-3.18.0.jar", "commons-codec-1.17.1.jar", "xz-1.10.jar"]) {
    assert.match(build, new RegExp(jar.replaceAll(".", "\\.")), jar)
  }
  assert.match(build, /apksigner sign/)
  for (const abi of ["arm64-v8a", "x86_64"]) {
    const prebuilt = path.join(android, "runtime/prebuilt", abi)
    const jniProot = fs.readFileSync(path.join(prebuilt, "jniLibs", abi, "libproot.so"))
    const jniTalloc = fs.readFileSync(path.join(prebuilt, "jniLibs", abi, "libtalloc.so"))
    const assetProot = fs.readFileSync(path.join(prebuilt, "assets/runtime/proot/proot"))
    assert.ok(!jniProot.includes(Buffer.from("libtalloc.so.2\0")), abi + " libproot SONAME should be patched")
    assert.ok(jniProot.includes(Buffer.from("libtalloc.so\0")), abi + " libproot needs libtalloc.so")
    assert.ok(!jniTalloc.includes(Buffer.from("libtalloc.so.2\0")), abi + " libtalloc SONAME should be patched")
    assert.ok(!assetProot.includes(Buffer.from("/data/data/com.termux/files/usr/lib\0")), abi + " PRoot RUNPATH should be $ORIGIN")
  }
})

test("Android runtime manifest matches the rootfs asset", { skip: runtimeSkip }, () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  assert.equal(manifest.abi, expectedAbi)
  assert.match(manifest.ubuntu, /^24\.04/)
  assert.match(manifest.node, /^v24\./)
  assert.match(manifest.opencode, /^v2\.6\.7/)
  if (expectedAbi === "x86_64") assert.equal(manifest.renameatShim, true)
  assert.equal(manifest.studio, "0.1.0")
  assert.equal(manifest.rootfs.asset, "runtime/" + rootfsName)
  const stat = fs.statSync(rootfsPath)
  assert.equal(manifest.rootfs.bytes, stat.size)
  const hash = crypto.createHash("sha256").update(fs.readFileSync(rootfsPath)).digest("hex")
  assert.equal(manifest.rootfs.sha256, hash)
  for (const name of ["proot", "loader", "libtalloc.so.2", "libandroid-shmem.so"]) {
    assert.ok(fs.statSync(path.join(runtimeAssets, "proot", name)).size > 0, name)
  }
  for (const name of ["libproot.so", "libproot-loader.so", "libtalloc.so", "libandroid-shmem.so"]) {
    assert.ok(fs.statSync(path.join(android, "app/src/main/jniLibs", expectedAbi, name)).size > 0, name)
  }
})

test("Android rootfs has Node, OpenCode, Studio, git/openssl/ripgrep and the download bridge", { skip: pythonSkip }, () => {
  const result = python(`
import json, sys, tarfile
path = sys.argv[1]
want = {
    "opt/node/bin/node", "opt/opencode/opencode", "opt/opencode-studio/dist/index.html",
    "opt/opencode-studio/bin/opencode-studio.mjs", "usr/local/bin/opencode", "tmp/opencode",
    "usr/bin/git", "usr/bin/openssl", "usr/bin/rg", "etc/resolv.conf", "bin", "lib",
}
want.update(sys.argv[2:])
found, symlinks, hardlinks, bridge = set(), 0, 0, False
with tarfile.open(path, "r:xz") as tar:
    for entry in tar:
        name = entry.name.lstrip("./")
        if name in want:
            if entry.isdir() or entry.isfile() or entry.issym():
                found.add(name)
        if entry.issym():
            symlinks += 1
        if entry.islnk():
            hardlinks += 1
        if entry.isfile() and name.startswith("opt/opencode-studio/dist/assets/") and entry.size < 8_000_000:
            data = tar.extractfile(entry).read()
            if b"OpenCodeStudioAndroid" in data:
                bridge = True
        if entry.isfile() and name == "usr/local/bin/opencode":
            wrapper = tar.extractfile(entry).read()
            found.add("opencode-wrapper")
            assert_ok = b"/opt/opencode/opencode" in wrapper
            found.add("opencode-wrapper-ok" if assert_ok else "opencode-wrapper-bad")
        if entry.isfile() and name == "opt/node/bin/node":
            mode = entry.mode & 0o111
            found.add("node-exec" if mode else "node-noexec")
        if entry.isfile() and name == "tmp/opencode":
            found.add("tmp-opencode-file")
print(json.dumps({"found": sorted(found), "symlinks": symlinks, "hardlinks": hardlinks, "bridge": bridge}))
`, [rootfsPath, ...(expectedAbi === "x86_64" ? ["opt/opencode-studio/lib/librenameat.so"] : [])])
  for (const name of ["opt/node/bin/node", "opt/opencode/opencode", "opt/opencode-studio/dist/index.html", "opt/opencode-studio/bin/opencode-studio.mjs", "usr/local/bin/opencode", "tmp/opencode", "usr/bin/git", "usr/bin/openssl", "usr/bin/rg", "etc/resolv.conf", "bin", "lib", "opencode-wrapper-ok", "node-exec"]) {
    assert.ok(result.found.includes(name), "rootfs missing " + name + " (found: " + result.found.join(", ") + ")")
  }
  assert.ok(result.symlinks > 100, "expected base-image symlinks")
  assert.ok(result.hardlinks >= 1, "expected base-image hardlinks")
  assert.ok(result.bridge, "web bundle lacks OpenCodeStudioAndroid download bridge")
  if (expectedAbi === "x86_64") assert.ok(result.found.includes("opt/opencode-studio/lib/librenameat.so"), "rootfs missing x86_64 renameat shim")
})

test("Android APK is signed and contains the emulator-free runtime payload", { skip: !fs.existsSync(apkPath) ? "APK not built (run bash android/build-apk.sh)" : !hasPython ? "python3 is required for archive inspection" : false }, () => {
  const result = python(`
import hashlib, json, sys, zipfile
apk = sys.argv[1]
z = zipfile.ZipFile(apk)
names = set(z.namelist())
manifest = json.loads(z.read("assets/runtime/manifest.json"))
abi = manifest["abi"]
rootfs_asset = "assets/" + manifest["rootfs"]["asset"]
rootfs = z.read(rootfs_asset)
dex = z.read("classes.dex")
result = {
    "manifest_sha": manifest["rootfs"]["sha256"],
    "asset_sha": hashlib.sha256(rootfs).hexdigest(),
    "bytes": len(rootfs),
    "entries": sorted(names & {
        "AndroidManifest.xml", "resources.arsc", "classes.dex",
        "assets/runtime/manifest.json", rootfs_asset,
        "assets/runtime/proot/proot", "assets/runtime/proot/loader",
        "assets/runtime/proot/libtalloc.so.2", "assets/runtime/proot/libandroid-shmem.so",
        "lib/" + abi + "/libproot.so", "lib/" + abi + "/libproot-loader.so",
        "lib/" + abi + "/libtalloc.so", "lib/" + abi + "/libandroid-shmem.so",
    }),
    "rootfs_stored": z.getinfo(rootfs_asset).compress_type == zipfile.ZIP_STORED,
    "dex_has_app": b"io/github/cfyz1297/opencodestudio/MainActivity" in dex,
    "dex_has_service": b"io/github/cfyz1297/opencodestudio/StudioService" in dex,
    "dex_has_bridge": b"OpenCodeStudioAndroid" in dex,
    "dex_has_commons_io": b"org/apache/commons/io/input/NullInputStream" in dex,
    "dex_has_xz": b"org/tukaani/xz/XZInputStream" in dex,
}
print(json.dumps(result))
`, [apkPath])
  const required = ["AndroidManifest.xml", "resources.arsc", "classes.dex", "assets/runtime/manifest.json", "assets/runtime/" + rootfsName, "assets/runtime/proot/proot", "assets/runtime/proot/loader", "assets/runtime/proot/libtalloc.so.2", "assets/runtime/proot/libandroid-shmem.so", "lib/" + expectedAbi + "/libproot.so", "lib/" + expectedAbi + "/libproot-loader.so", "lib/" + expectedAbi + "/libtalloc.so", "lib/" + expectedAbi + "/libandroid-shmem.so"]
  for (const name of required) assert.ok(result.entries.includes(name), "APK missing " + name)
  assert.equal(result.asset_sha, result.manifest_sha)
  assert.ok(result.bytes > 100 * 1024 * 1024)
  assert.ok(result.rootfs_stored, "rootfs asset must be stored uncompressed in the APK")
  for (const key of ["dex_has_app", "dex_has_service", "dex_has_bridge", "dex_has_commons_io", "dex_has_xz"]) assert.ok(result[key], key)
  const verify = spawnSync("apksigner", ["verify", "--verbose", "--print-certs", apkPath], { encoding: "utf8" })
  if (verify.error?.code !== "ENOENT") {
    assert.equal(verify.status, 0, verify.stderr || verify.stdout)
    assert.match(verify.stdout, /CN=OpenCode Studio/)
    assert.match(verify.stdout, /APK Signature Scheme v2/)
  }
  const align = spawnSync("zipalign", ["-c", "-p", "4", apkPath], { encoding: "utf8" })
  if (align.error?.code !== "ENOENT") assert.equal(align.status, 0, align.stdout + align.stderr)
})
