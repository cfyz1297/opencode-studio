import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"
import { createTarGz } from "../src/server/archive.mjs"
import {
  bundledEnginePath,
  checkEngineUpdate,
  expectedChecksum,
  findBinary,
  installEngine,
  latestRelease,
  officialAssetName,
  platformTarget,
  isTermux,
  resolveBinary,
  resolveEngineRelease,
  runVersion,
  safeRemoveDownloads,
  sha256File,
} from "../src/server/opencode-installer.mjs"
import { DEFAULT_SETTINGS, mergeSettings } from "../src/server/settings.mjs"

test("platform targets and asset names cover supported platforms", () => {
  assert.equal(officialAssetName({ platform: "linux", arch: "arm64" }), "opencode-linux-arm64.tar.gz")
  assert.equal(officialAssetName({ platform: "darwin", arch: "arm64" }), "opencode-darwin-arm64.zip")
  assert.equal(officialAssetName({ platform: "win32", arch: "x64" }), "opencode-windows-x64.zip")
  assert.equal(officialAssetName({ platform: "freebsd", arch: "x64" }), null)
  assert.deepEqual(platformTarget("linux", "arm64", {}), { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" })
  assert.equal(platformTarget("linux", "arm64", { PREFIX: "/data/data/com.termux/files/usr" }).kind, "termux")
  assert.equal(platformTarget("linux", "arm64", { PREFIX: "/usr" }).kind, "official")
  assert.equal(isTermux({ PREFIX: "/usr" }), false)
  assert.equal(isTermux({}), false)
  assert.equal(platformTarget("darwin", "x64", {}).kind, "official")
  assert.equal(platformTarget("darwin", "arm64", {}).arch, "arm64")
  assert.equal(platformTarget("win32", "x64", {}).arch, "x64")
  assert.equal(platformTarget("win32", "arm64", {}).kind, "official")
  assert.equal(platformTarget("freebsd", "x64", {}), null)
  assert.equal(platformTarget("linux", "ia32", {}), null)
  assert.equal(platformTarget("darwin", "ia32", {}), null)
  assert.equal(platformTarget("win32", "ia32", {}), null)
  assert.equal(platformTarget("linux", "arm64", { TERMUX_VERSION: "1" }).kind, "termux")
  const linux64 = platformTarget("linux", "x64", {})
  assert.equal(linux64.kind, "official")
  assert.match(linux64.arch, /^x64/)
  const originalGetReport = process.report.getReport
  try {
    process.report.getReport = () => { throw new Error("no report") }
    assert.match(platformTarget("linux", "x64", {}).arch, /^x64/)
    process.report.getReport = () => ({ header: {} })
    assert.equal(platformTarget("linux", "x64", {}).arch, "x64-musl")
  } finally {
    process.report.getReport = originalGetReport
  }
  const reportDescriptor = Object.getOwnPropertyDescriptor(process, "report")
  try {
    Object.defineProperty(process, "report", { value: undefined, configurable: true })
    assert.match(platformTarget("linux", "x64", {}).arch, /^x64/)
  } finally {
    if (reportDescriptor) Object.defineProperty(process, "report", reportDescriptor)
  }
})

test("installer rejects missing assets, malformed checksums and bad target metadata", async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const responses = {
    "https://api.github.com/repos/acme/empty/releases/latest": { tag_name: "v1.2.3", assets: [] },
    "https://api.github.com/repos/acme/termux-empty/releases/latest": { tag_name: "v1.2.3", assets: [{ name: "notes.txt", browser_download_url: "http://example.test/notes.txt" }] },
    "https://api.github.com/repos/acme/opencode/releases/latest": { tag_name: "v1.2.3", assets: [{ name: "opencode-linux-arm64.tar.gz", browser_download_url: "http://example.test/x.tar.gz", size: 1 }] },
    "http://example.test/malformed.sha256": "not-a-checksum",
    "http://example.test/SHA256SUMS": "0".repeat(64) + "  other.bin\n",
    "https://api.github.com/repos/acme/none/releases/latest": {},
    "https://api.github.com/repos/anomalyco/opencode/releases/latest": { tag_name: "v1.0.0", assets: [] },
    "https://api.github.com/repos/cfyz1297/opencode-termux/releases/latest": { tag_name: "v1.0.0", assets: [] },
  }
  globalThis.fetch = async (url) => {
    const key = String(url)
    if (key in responses) {
      const value = responses[key]
      return new Response(typeof value === "string" ? value : JSON.stringify(value), { status: 200, headers: typeof value === "string" ? {} : { "content-type": "application/json" } })
    }
    return new Response("missing", { status: 404 })
  }
  const settings = { updates: { repository: "acme/empty", termuxRepository: "acme/termux-empty" } }
  await assert.rejects(resolveEngineRelease(settings, { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" }), /No release asset/)
  await assert.rejects(resolveEngineRelease(settings, { kind: "termux", platform: "android", arch: "aarch64" }), /No Termux asset/)
  const bareRelease = await latestRelease("acme/none")
  assert.deepEqual(bareRelease, { version: "", tag: "v", assets: [], publishedAt: null })
  await assert.rejects(resolveEngineRelease(undefined, { kind: "official", platform: "linux", arch: "arm64" }), /No release asset/)
  await assert.rejects(resolveEngineRelease(undefined, { kind: "termux", platform: "android", arch: "aarch64" }), /No Termux asset/)
  await assert.rejects(resolveEngineRelease(settings, null), /not supported by the managed/)
  await assert.rejects(expectedChecksum({ checksumAsset: null, asset: { name: "x" } }), /no checksum asset/i)
  await assert.rejects(expectedChecksum({ checksumAsset: { name: "x.sha256", url: "http://example.test/malformed.sha256" }, asset: { name: "x" } }), /malformed/i)
  await assert.rejects(expectedChecksum({ checksumAsset: { name: "SHA256SUMS", url: "http://example.test/SHA256SUMS" }, asset: { name: "wanted.bin" } }), /No checksum entry/)
  const noUpdate = await checkEngineUpdate({}, { updates: { repository: "acme/opencode", termuxRepository: "acme/termux-empty" } }, null, { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" })
  assert.equal(noUpdate.updateAvailable, true)
  assert.equal(noUpdate.latest, "1.2.3")
  assert.equal(runVersion(null).ok, false)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-installer-edge-"))
  try {
    const paths = createPaths(temp)
    for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.engineBinDir]) ensureDir(item, 0o700)
    assert.equal(bundledEnginePath(paths), path.join(paths.engineBinDir, process.platform === "win32" ? "opencode.exe" : "opencode"))
    fs.writeFileSync(path.join(paths.engineDownloads, "partial.bin"), "x")
    safeRemoveDownloads(paths)
    assert.equal(fs.existsSync(paths.engineDownloads), false)
    responses["https://api.github.com/repos/anomalyco/opencode/releases/latest"] = { tag_name: "v1.2.3", assets: [{ name: "opencode-linux-arm64.tar.gz", browser_download_url: "http://example.test/asset", size: 1 }] }
    responses["https://api.github.com/repos/acme/weird/releases/latest"] = {}
    responses["https://api.github.com/repos/acme/termux-nosum/releases/latest"] = { tag_name: "v2.9.9", assets: [{ name: "other.zip", browser_download_url: "http://example.test/other.zip", size: 1 }] }
    responses["http://example.test/starsums"] = "a".repeat(64) + " *opencode-linux-arm64.tar.gz\n"
    assert.equal((await latestRelease("acme/weird")).version, "")
    assert.equal((await latestRelease("acme/weird")).assets.length, 0)
    const termuxNoSum = await resolveEngineRelease({ updates: { termuxRepository: "acme/termux-nosum" } }, { kind: "termux", platform: "android", arch: "aarch64" })
    assert.equal(termuxNoSum.asset.name, "other.zip")
    assert.equal(termuxNoSum.checksumAsset, null)
    assert.equal(await expectedChecksum({ checksumAsset: { name: "SHA256SUMS", url: "http://example.test/starsums" }, asset: { name: "opencode-linux-arm64.tar.gz" } }), "a".repeat(64))
    assert.equal((await checkEngineUpdate({}, { updates: { repository: "acme/opencode", termuxRepository: "acme/termux-empty" } }, "9.9.9", { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" })).updateAvailable, false)
    await assert.rejects(installEngine({
      paths,
      settings: { updates: { repository: "anomalyco/opencode" } },
      target: { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" },
      version: "0.0.1",
    }), /does not match latest/)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test("binary discovery, version check and checksum work on local files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-installer-bin-"))
  try {
    const script = path.join(dir, "opencode")
    fs.writeFileSync(script, "#!/bin/sh\necho 'opencode 2.7.1'\n", { mode: 0o755 })
    assert.equal(findBinary(dir), script)
    assert.equal(findBinary(path.join(dir, "nested")), null)
    const originalReaddir = fs.readdirSync
    try {
      fs.readdirSync = () => Array.from({ length: 5001 }, (_, index) => ({ name: "f" + index, isDirectory: () => false, isFile: () => false }))
      assert.equal(findBinary(path.join(dir, "many")), null)
    } finally {
      fs.readdirSync = originalReaddir
    }
    assert.deepEqual(runVersion(script), { ok: true, version: "2.7.1" })
    assert.equal(runVersion(path.join(dir, "missing")).ok, false)
    assert.equal(sha256File(script), crypto.createHash("sha256").update(fs.readFileSync(script)).digest("hex"))
    const paths = createPaths(path.join(dir, "studio"))
    const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: script } })
    const resolved = resolveBinary(paths, settings, {})
    assert.equal(resolved.source, "configured")
    assert.equal(resolved.version, "2.7.1")
    const emptySettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: "" } })
    assert.equal(resolveBinary(paths, emptySettings, { PATH: "" }), null)
    assert.equal(resolveBinary(paths, emptySettings, { PATH: "", OPENCODE_BIN: script }).source, "env")
    assert.equal(resolveBinary(paths, emptySettings, { PATH: "", OPENCODE_STUDIO_BUNDLED_OPENCODE: script }).source, "bundled")
    const prefix = path.join(dir, "prefix")
    ensureDir(path.join(prefix, "bin"), 0o700)
    fs.copyFileSync(script, path.join(prefix, "bin", "opencode"))
    assert.equal(resolveBinary(paths, emptySettings, { PATH: "", PREFIX: prefix }).source, "termux")
    const pathBin = path.join(dir, "pathbin")
    ensureDir(pathBin, 0o700)
    fs.copyFileSync(script, path.join(pathBin, "opencode"))
    assert.equal(resolveBinary(paths, emptySettings, { PATH: pathBin }).source, "path")
    const noVersion = path.join(dir, "noversion")
    fs.writeFileSync(noVersion, "#!/bin/sh\necho hello\n", { mode: 0o755 })
    assert.equal(runVersion(noVersion).ok, false)
    const stderrScript = path.join(dir, "stderr-version")
    fs.writeFileSync(stderrScript, "#!/bin/sh\necho 'opencode 3.0.0' >&2\n", { mode: 0o755 })
    assert.deepEqual(runVersion(stderrScript), { ok: true, version: "3.0.0" })
  const directoryCandidate = path.join(dir, "not-a-file")
    ensureDir(directoryCandidate, 0o700)
    assert.equal(resolveBinary(paths, mergeSettings(DEFAULT_SETTINGS, { engine: { path: directoryCandidate } }), {}), null)
    const originalStat = fs.statSync
    try {
      fs.statSync = (target) => {
        if (target === directoryCandidate) throw new Error("stat failed")
        return originalStat(target)
      }
      assert.equal(resolveBinary(paths, mergeSettings(DEFAULT_SETTINGS, { engine: { path: directoryCandidate } }), {}), null)
    } finally {
      fs.statSync = originalStat
    }
    const missingCandidate = path.join(dir, "missing-candidate")
    assert.equal(resolveBinary(paths, mergeSettings(DEFAULT_SETTINGS, { engine: { path: missingCandidate } }), { OPENCODE_BIN: missingCandidate, PATH: "" }), null)
    assert.equal(resolveBinary(paths, mergeSettings(DEFAULT_SETTINGS, { engine: { path: script } }), { OPENCODE_BIN: script }).source, "configured")
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")
    const winBinary = path.join(paths.engineBinDir, "opencode.exe")
    ensureDir(paths.engineBinDir, 0o700)
    fs.writeFileSync(winBinary, "#!/bin/sh\necho 'opencode 2.8.0'\n", { mode: 0o755 })
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true })
      assert.match(bundledEnginePath(paths), /opencode\.exe$/)
      assert.equal(resolveBinary(paths, emptySettings, { PATH: "" }).path, winBinary)
    } finally {
      if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("release lookup and checksum parsing use the selected repository and target", async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  const assets = [
    { name: "opencode-linux-arm64.tar.gz", browser_download_url: "http://example.test/opencode-linux-arm64.tar.gz", size: 100 },
    { name: "SHA256SUMS", browser_download_url: "http://example.test/SHA256SUMS", size: 80 },
    { name: "opencode-termux-v2.9.9-android-aarch64.zip", browser_download_url: "http://example.test/termux.zip", size: 50 },
    { name: "opencode-termux-v2.9.9-android-aarch64.zip.sha256", browser_download_url: "http://example.test/termux.zip.sha256", size: 64 },
  ]
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).includes("acme/missing")) return new Response("not found", { status: 404 })
    if (String(url).includes("/releases/latest")) {
      return new Response(JSON.stringify({ tag_name: "v2.9.9", assets, published_at: "2026-01-02T03:04:05Z" }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (String(url).endsWith("/SHA256SUMS")) return new Response("a".repeat(64) + "  opencode-linux-arm64.tar.gz\n", { status: 200 })
    if (String(url).endsWith(".sha256")) return new Response("b".repeat(64) + "  termux.zip\n", { status: 200 })
    return new Response("not found", { status: 404 })
  }
  const settings = { updates: { repository: "acme/opencode", termuxRepository: "acme/termux" } }
  const release = await latestRelease("acme/opencode")
  assert.equal(release.version, "2.9.9")
  assert.equal(release.publishedAt, "2026-01-02T03:04:05Z")
  const official = await resolveEngineRelease(settings, { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" })
  assert.equal(official.asset.name, "opencode-linux-arm64.tar.gz")
  assert.equal(await expectedChecksum(official), "a".repeat(64))
  const termux = await resolveEngineRelease(settings, { kind: "termux", platform: "android", arch: "aarch64" })
  assert.equal(termux.asset.name, "opencode-termux-v2.9.9-android-aarch64.zip")
  assert.equal(termux.checksumAsset.name, "opencode-termux-v2.9.9-android-aarch64.zip.sha256")
  assert.equal(await expectedChecksum(termux), "b".repeat(64))
  const update = await checkEngineUpdate({}, settings, "2.6.7", { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" })
  assert.equal(update.updateAvailable, true)
  assert.equal(update.latest, "2.9.9")
  await assert.rejects(latestRelease("acme/missing"), /HTTP 404/)
  await assert.rejects(expectedChecksum({ checksumAsset: { name: "SHA256SUMS", url: "http://example.test/SHA256SUMS" }, asset: { name: "unknown-asset" } }), /No checksum entry/)
  assert.ok(calls.some((url) => url.includes("acme/opencode")))
})

test("installEngine extracts a verified archive and rejects a bad checksum", async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-installer-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.engineBinDir]) ensureDir(item, 0o700)
  const archive = createTarGz([{ name: "bin/opencode", data: "#!/bin/sh\necho 'opencode 9.9.9'\n", mode: 0o755 }])
  const goodHash = crypto.createHash("sha256").update(archive).digest("hex")
  const server = http.createServer((req, res) => {
    if (req.url === "/asset.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip", "content-length": archive.length })
      res.end(archive)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = "http://127.0.0.1:" + server.address().port
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let checksum = goodHash
  globalThis.fetch = async (url) => {
    if (String(url).includes("/releases/latest")) {
      return new Response(JSON.stringify({
        tag_name: "v9.9.9",
        assets: [
          { name: "opencode-linux-arm64.tar.gz", browser_download_url: base + "/asset.tar.gz", size: archive.length },
          { name: "SHA256SUMS", browser_download_url: "http://example.test/SHA256SUMS", size: 80 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (String(url).endsWith("/SHA256SUMS")) return new Response(checksum + "  opencode-linux-arm64.tar.gz\n", { status: 200 })
    return new Response("not found", { status: 404 })
  }
  const settings = mergeSettings(DEFAULT_SETTINGS, { updates: { repository: "acme/opencode" } })
  const target = { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" }
  const logger = { info() {}, warn() {}, error() {}, debug() {}, addSecret() {} }
  const progress = []
  const result = await installEngine({ paths, settings, logger, target, onProgress: (phase) => progress.push(phase.phase) })
  assert.equal(result.version, "9.9.9")
  assert.equal(result.path, path.join(paths.engineBinDir, "opencode"))
  assert.equal(spawnSync(result.path, ["--version"], { encoding: "utf8" }).stdout.trim(), "opencode 9.9.9")
  assert.deepEqual(fs.readdirSync(paths.engineDownloads), [])
  assert.ok(progress.includes("download"))
  assert.ok(progress.includes("verify"))
  assert.ok(progress.includes("extract"))
  assert.ok(progress.includes("install"))

  checksum = "0".repeat(64)
  await assert.rejects(installEngine({ paths, settings, logger, target }), /Checksum mismatch/)
  assert.deepEqual(fs.readdirSync(paths.engineDownloads), [])
  assert.equal(fs.existsSync(result.path), true)
  checksum = goodHash
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    const winDestination = path.join(paths.engineBinDir, "opencode.exe")
    fs.writeFileSync(winDestination, "old-binary", { mode: 0o755 })
    const winResult = await installEngine({ paths, settings, logger, target })
    assert.equal(winResult.path, winDestination)
    assert.equal(spawnSync(winDestination, ["--version"], { encoding: "utf8" }).stdout.trim(), "opencode 9.9.9")
  } finally {
    if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor)
  }
})

test("installEngine rejects archives without a binary and binaries that fail to start", async (t) => {
  const originalFetch = globalThis.fetch
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-installer-bad-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.engineBinDir]) ensureDir(item, 0o700)
  const noBinary = createTarGz([{ name: "README.txt", data: "no binary here" }])
  const badArchive = createTarGz([{ name: "bin/opencode", data: "#!/bin/sh\necho no-version\n", mode: 0o755 }])
  const server = http.createServer((req, res) => {
    const archive = req.url === "/bad.tar.gz" ? badArchive : noBinary
    res.writeHead(200, { "content-type": "application/gzip", "content-length": archive.length })
    res.end(archive)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = "http://127.0.0.1:" + server.address().port
  t.after(() => {
    globalThis.fetch = originalFetch
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let asset = "no-binary.tar.gz"
  let checksum = crypto.createHash("sha256").update(noBinary).digest("hex")
  globalThis.fetch = async (url) => {
    if (String(url).includes("/releases/latest")) {
      return new Response(JSON.stringify({
        tag_name: "v9.9.9",
        assets: [
          { name: "opencode-linux-arm64.tar.gz", browser_download_url: base + "/" + asset, size: 0 },
          { name: "SHA256SUMS", browser_download_url: "http://example.test/SHA256SUMS", size: 80 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (String(url).endsWith("/SHA256SUMS")) return new Response(checksum + "  opencode-linux-arm64.tar.gz\n", { status: 200 })
    return new Response("not found", { status: 404 })
  }
  const settings = mergeSettings(DEFAULT_SETTINGS, { updates: { repository: "acme/opencode" } })
  const target = { kind: "official", platform: "linux", arch: "arm64", suffix: "tar.gz" }
  await assert.rejects(installEngine({ paths, settings, target }), /does not contain an opencode binary/)
  asset = "bad.tar.gz"
  checksum = crypto.createHash("sha256").update(badArchive).digest("hex")
  await assert.rejects(installEngine({ paths, settings, target }), /Downloaded binary failed to start/)
})
