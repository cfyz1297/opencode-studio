import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"
import { EngineManager } from "../src/server/engine.mjs"
import { officialAssetName, platformTarget } from "../src/server/opencode-installer.mjs"
import { DEFAULT_SETTINGS, mergeSettings } from "../src/server/settings.mjs"

const fakeEngineSource = [
  'const http = require("node:http")',
  'if (process.argv.includes("--version")) { console.log("opencode 2.0.0"); process.exit(0) }',
  'const args = process.argv.slice(2)',
  'const host = args[args.indexOf("--hostname") + 1] || "127.0.0.1"',
  'const port = Number(args[args.indexOf("--port") + 1] || 0)',
  'for (let i = 0; i < 1200; i++) console.log("engine-line-" + i)',
  'console.log("")',
  'console.log("engine-marker")',
  'const server = http.createServer((req, res) => {',
  '  if (req.url === "/api/info") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })); return }',
  '  res.writeHead(404); res.end()',
  '})',
  'server.listen(port, host)',
  'process.on("SIGTERM", () => { console.log("engine-shutdown"); setTimeout(() => process.exit(0), 50) })',
  '',
].join("\n")

test("EngineManager starts a fake engine and flushes buffered logs on stop", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-log-"))
  const paths = createPaths(path.join(dir, "studio"))
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  ensureDir(paths.engineDir, 0o700)
  ensureDir(paths.engineDownloads, 0o700)
  const script = path.join(dir, "fake-engine.cjs")
  const binary = path.join(dir, "fake-opencode")
  fs.writeFileSync(script, fakeEngineSource)
  fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
  const current = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: true, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  const engine = new EngineManager({ paths, getSettings: () => current, logger, env: { ...process.env } })
  try {
    const status = await engine.start()
    assert.equal(status.state, "running")
    assert.equal((await engine.start()).state, "running")
    assert.equal(status.version, "2.0.0")
    const logs = engine.logs(200)
    assert.ok(logs.includes("engine-marker"), "latest engine output is visible")
    const restarted = await engine.restart()
    assert.equal(restarted.state, "running")
    await engine.stop()
    await engine.stop()
    assert.equal(engine.state, "stopped")
    const fileLines = fs.readFileSync(paths.engineLog, "utf8").trim().split("\n")
    assert.ok(fileLines.length <= 500)
    assert.ok(fileLines.some((line) => line.includes("engine-marker")))
  } finally {
    try { await engine.stop() } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager reports missing, outdated and failing installs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-errors-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const missing = mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing"), autoInstall: false, autoStart: false, autoRestart: false } })
    const engine = new EngineManager({ paths, getSettings: () => missing, logger, env: { PATH: "" } })
    assert.equal(engine.status().state, "stopped")
    assert.equal(engine.connection(), null)
    await assert.rejects(engine.start(), (error) => error.code === "engine_not_installed")
    assert.equal(engine.state, "error")
    await engine.stop()
    assert.equal(engine.state, "stopped")

    const oldScript = path.join(dir, "old-opencode")
    fs.writeFileSync(oldScript, "#!/bin/sh\necho 'opencode 1.2.3'\n", { mode: 0o755 })
    const outdated = mergeSettings(DEFAULT_SETTINGS, { engine: { path: oldScript, autoInstall: false, autoStart: false } })
    const oldEngine = new EngineManager({ paths, getSettings: () => outdated, logger, env: {} })
    await assert.rejects(oldEngine.start(), (error) => error.code === "engine_too_old")
    await oldEngine.stop()

    const failingInstall = new EngineManager({ paths, getSettings: () => missing, logger, env: {}, install: async () => { throw new Error("disk full") } })
    await assert.rejects(failingInstall.install(), (error) => error.code === "install_failed" && /disk full/.test(error.message))
    const blankInstall = new EngineManager({ paths, getSettings: () => missing, logger, env: {}, install: async () => { throw {} } })
    await assert.rejects(blankInstall.install(), (error) => error.code === "install_failed" && /OpenCode install failed/.test(error.message))
    const autoFail = new EngineManager({ paths, getSettings: () => mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing-auto"), autoInstall: true, autoStart: false } }), logger, env: {}, install: async () => { throw new Error("auto install broke") } })
    await assert.rejects(autoFail.start(), (error) => error.code === "install_failed" && /auto install broke/.test(error.message))
    fs.rmSync(paths.engineLog, { force: true })
    const fresh = new EngineManager({ paths, getSettings: () => missing, logger, env: {} })
    assert.deepEqual(fresh.logs(), [])
    assert.deepEqual(engine.logs(), [])
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => { throw new Error("offline") }
      await assert.rejects(engine.checkUpdate(), (error) => error.code === "update_check_failed")
      globalThis.fetch = async () => new Response(JSON.stringify({
        tag_name: "v9.9.9",
        assets: [
          { name: "opencode-linux-arm64.tar.gz", browser_download_url: "http://example.test/linux.tar.gz", size: 1 },
          { name: officialAssetName(platformTarget()), browser_download_url: "http://example.test/host.tar.gz", size: 1 },
          { name: "opencode-termux-v9.9.9-android-aarch64.zip", browser_download_url: "http://example.test/termux.zip", size: 1 },
          { name: "SHA256SUMS", browser_download_url: "http://example.test/SHA256SUMS", size: 1 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } })
      const update = await engine.checkUpdate()
      assert.equal(update.latest, "9.9.9")
      assert.equal(update.updateAvailable, true)
    } finally {
      globalThis.fetch = originalFetch
    }
    const silentCrash = path.join(dir, "silent-crash-opencode")
    fs.writeFileSync(silentCrash, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; exit 0; fi\nexit 4\n", { mode: 0o755 })
    const silentSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: silentCrash, autoInstall: false, autoStart: false, autoRestart: false } })
    const silentEngine = new EngineManager({ paths, getSettings: () => silentSettings, logger, env: {} })
    silentEngine.lastError = "prior failure"
    await assert.rejects(silentEngine.start(), (error) => /exited during startup/.test(error.message) && /exited unexpectedly/.test(error.message))
    await silentEngine.stop()
    silentEngine.lastError = null
    await assert.rejects(silentEngine.start(), (error) => /exited during startup/.test(error.message) && /exited unexpectedly/.test(error.message))
    await silentEngine.stop()
    const progressSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: "/auto/opencode", autoInstall: false, autoStart: true, autoRestart: false } })
    const progressEngine = new EngineManager({
      paths,
      getSettings: () => progressSettings,
      logger,
      env: {},
      install: async ({ onProgress }) => {
        onProgress({ phase: "download", percent: 42 })
        return { path: "/auto/opencode", version: "2.3.0" }
      },
    })
    const progressUpdate = await progressEngine.update()
    assert.equal(progressUpdate.status.state, "error")
    assert.ok(progressEngine.lastError)
    await progressEngine.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager survives delayed info polling and an unwritable log path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-delay-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const delayedSource = fakeEngineSource.replace(
      'if (req.url === "/api/info") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })); return }',
      'if (req.url === "/api/info") { if (!globalThis.slowOnce) { globalThis.slowOnce = true; setTimeout(() => { try { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })) } catch {} }, 2200); return } res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })); return }',
    )
    const delayedScript = path.join(dir, "delayed-engine.cjs")
    const delayedBinary = path.join(dir, "delayed-opencode")
    fs.writeFileSync(delayedScript, delayedSource)
    fs.writeFileSync(delayedBinary, "#!/bin/sh\nexec '" + process.execPath + "' '" + delayedScript + "' \"$@\"\n", { mode: 0o755 })
    const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: delayedBinary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const delayedEngine = new EngineManager({ paths, getSettings: () => settings, logger, env: { PATH: process.env.PATH } })
    const status = await delayedEngine.start()
    assert.equal(status.state, "running")
    await delayedEngine.stop()
    fs.rmSync(paths.engineLog, { recursive: true, force: true })
    fs.mkdirSync(paths.engineLog, { recursive: true })
    const normalScript = path.join(dir, "normal-engine.cjs")
    const normalBinary = path.join(dir, "normal-opencode")
    fs.writeFileSync(normalScript, fakeEngineSource)
    fs.writeFileSync(normalBinary, "#!/bin/sh\nexec '" + process.execPath + "' '" + normalScript + "' \"$@\"\n", { mode: 0o755 })
    const normalSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: normalBinary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const logDirEngine = new EngineManager({ paths, getSettings: () => normalSettings, logger, env: { PATH: process.env.PATH } })
    await logDirEngine.start()
    assert.ok(logDirEngine.logs(10).some((line) => line.includes("engine-marker")))
    await logDirEngine.stop()
    assert.equal(logDirEngine.state, "stopped")
    assert.equal(fs.statSync(paths.engineLog).isDirectory(), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager cancels slow installs, clears restart timers and handles update fallbacks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-cancel-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  const script = path.join(dir, "fake-engine.cjs")
  const binary = path.join(dir, "fake-opencode")
  fs.writeFileSync(script, fakeEngineSource)
  fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
  try {
    const missingSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing"), autoInstall: true, autoStart: false, autoRestart: false } })
    const cancelEngine = new EngineManager({
      paths,
      getSettings: () => missingSettings,
      logger,
      env: {},
      install: async () => { await new Promise((resolve) => setTimeout(resolve, 40)); return { path: binary, version: "2.0.0" } },
    })
    const cancelling = assert.rejects(cancelEngine.start(), (error) => error.code === "cancelled")
    await new Promise((resolve) => setTimeout(resolve, 10))
    await cancelEngine.stop()
    await cancelling
    const restartSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: false, autoRestart: true, hostname: "127.0.0.1", port: 0 } })
    const restartEngine = new EngineManager({ paths, getSettings: () => restartSettings, logger, env: { PATH: process.env.PATH } })
    await restartEngine.start()
    process.kill(-restartEngine.pid, "SIGKILL")
    const waitForTimer = async (expected) => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && Boolean(restartEngine.restartTimer) !== expected) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await waitForTimer(true)
    assert.notEqual(restartEngine.restartTimer, null)
    await restartEngine.start()
    assert.equal(restartEngine.restartTimer, null)
    assert.equal(restartEngine.state, "running")
    process.kill(-restartEngine.pid, "SIGKILL")
    await waitForTimer(true)
    assert.notEqual(restartEngine.restartTimer, null)
    await restartEngine.stop()
    assert.equal(restartEngine.restartTimer, null)
    assert.equal(restartEngine.state, "stopped")
    const failingUpdate = new EngineManager({ paths, getSettings: () => restartSettings, logger, env: {}, install: async () => { throw {} } })
    await assert.rejects(failingUpdate.update(), (error) => error.code === "update_failed" && error.message === "OpenCode update failed")
    const mutableSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: false, autoRestart: false } })
    const newPath = path.join(paths.engineBinDir, "opencode")
    const saveFailureEngine = new EngineManager({ paths, getSettings: () => mutableSettings, logger, env: {}, install: async () => ({ path: newPath, version: "2.0.0" }) })
    fs.rmSync(paths.settings, { recursive: true, force: true })
    fs.mkdirSync(paths.settings, { recursive: true })
    const updated = await saveFailureEngine.update()
    assert.equal(updated.path, newPath)
    assert.equal(mutableSettings.engine.path, newPath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager handles IPv6, bad startup JSON, spawn errors and ready timeouts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-edges-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  const writeEngine = (name, source) => {
    const script = path.join(dir, name + ".cjs")
    const binary = path.join(dir, name + "-opencode")
    fs.writeFileSync(script, source)
    fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
    return binary
  }
  try {
    const normalBinary = writeEngine("normal", fakeEngineSource)
    const ipv6Settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: normalBinary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "::1", port: 0 } })
    const ipv6Engine = new EngineManager({ paths, getSettings: () => ipv6Settings, logger, env: { PATH: process.env.PATH } })
    const ipv6Status = await ipv6Engine.start()
    assert.match(ipv6Status.baseUrl, /^http:\/\/\[::1\]:\d+$/)
    await ipv6Engine.stop()
    const noisySource = fakeEngineSource.replace(
      'if (req.url === "/api/info") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })); return }',
      'if (req.url === "/api/info") { globalThis.__hits = (globalThis.__hits || 0) + 1; res.writeHead(200, { "content-type": "application/json" }); if (globalThis.__hits === 1) { res.end("not json"); return } if (globalThis.__hits === 2) { res.end(""); return } res.end(JSON.stringify({ version: "2.0.0" })); return }',
    )
    const noisyBinary = writeEngine("noisy", noisySource)
    const noisySettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: noisyBinary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const noisyEngine = new EngineManager({ paths, getSettings: () => noisySettings, logger, env: { PATH: process.env.PATH } })
    assert.equal((await noisyEngine.start()).state, "running")
    await noisyEngine.stop()
    const vanishingScript = path.join(dir, "vanish.sh")
    fs.writeFileSync(vanishingScript, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; rm -f -- \"$0\"; exit 0; fi\nsleep 3600\n", { mode: 0o755 })
    const vanishSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: vanishingScript, autoInstall: false, autoStart: false, autoRestart: false } })
    const vanishEngine = new EngineManager({ paths, getSettings: () => vanishSettings, logger, env: { PATH: process.env.PATH }, readyTimeoutMs: 120 })
    await assert.rejects(vanishEngine.start(), /OpenCode|Timed out/)
    await vanishEngine.stop()
    const slowScript = path.join(dir, "slow.cjs")
    const slowBinary = path.join(dir, "slow-opencode")
    fs.writeFileSync(slowScript, 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)')
    fs.writeFileSync(slowBinary, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; exit 0; fi\nexec '" + process.execPath + "' '" + slowScript + "'\n", { mode: 0o755 })
    const slowSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: slowBinary, autoInstall: false, autoStart: false, autoRestart: false } })
    const slowEngine = new EngineManager({ paths, getSettings: () => slowSettings, logger, env: { PATH: process.env.PATH }, readyTimeoutMs: 80 })
    await assert.rejects(slowEngine.start(), /Timed out waiting for OpenCode to start/)
    await slowEngine.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager reports startup crashes and schedules auto-restart on later exit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-crash-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const crashScript = path.join(dir, "crash-opencode")
    fs.writeFileSync(crashScript, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; exit 0; fi\necho 'startup boom' >&2\nexit 3\n", { mode: 0o755 })
    const crashSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: crashScript, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const crashing = new EngineManager({ paths, getSettings: () => crashSettings, logger, env: { ...process.env } })
    await assert.rejects(crashing.start(), (error) => /exited during startup/.test(error.message) && /startup boom/.test(error.message))
    assert.equal(crashing.state, "error")
    await crashing.stop()

    const serverScript = path.join(dir, "later-crash.cjs")
    const wrapper = path.join(dir, "later-crash-opencode")
    fs.writeFileSync(serverScript, [
      'const http = require("node:http")',
      'if (process.argv.includes("--version")) { console.log("opencode 2.0.0"); process.exit(0) }',
      'require("node:fs").appendFileSync(process.env.COUNT_FILE, "start\\n")',
      'const args = process.argv.slice(2)',
      'const host = args[args.indexOf("--hostname") + 1] || "127.0.0.1"',
      'const port = Number(args[args.indexOf("--port") + 1] || 0)',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/info") {',
      '    res.writeHead(200, { "content-type": "application/json" })',
      '    res.end(JSON.stringify({ version: "2.0.0" }))',
      '    setTimeout(() => { server.close(); process.exit(7) }, 120)',
      '    return',
      '  }',
      '  res.writeHead(404); res.end()',
      '})',
      'server.listen(port, host)',
      '',
    ].join("\n"))
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec '" + process.execPath + "' '" + serverScript + "' \"$@\"\n", { mode: 0o755 })
    const markerFile = path.join(dir, "engine-starts.log")
    const laterSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: wrapper, autoInstall: false, autoStart: false, autoRestart: true, hostname: "127.0.0.1", port: 0, env: { COUNT_FILE: markerFile } } })
    const later = new EngineManager({ paths, getSettings: () => laterSettings, logger, env: { ...process.env } })
    try {
      const started = await later.start()
      assert.equal(started.state, "running")
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && later.state !== "error") await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(later.state, "error")
      assert.match(later.lastError, /exited unexpectedly/)
      const restartDeadline = Date.now() + 5000
      const startLines = () => fs.existsSync(markerFile) ? fs.readFileSync(markerFile, "utf8").trim().split("\n").filter(Boolean).length : 0
      while (Date.now() < restartDeadline && startLines() < 2) await new Promise((resolve) => setTimeout(resolve, 50))
      assert.ok(startLines() >= 2, "auto-restart timer starts the engine again")
    } finally {
      await later.stop()
    }
    assert.equal(later.state, "stopped")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager auto-installs a missing managed engine and reports install progress", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-autoinstall-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineBinDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const script = path.join(dir, "auto-engine.cjs")
    const template = path.join(dir, "auto-opencode")
    fs.writeFileSync(script, fakeEngineSource)
    fs.writeFileSync(template, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
    const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing-engine"), autoInstall: true, autoStart: false, autoRestart: false, hostname: "0.0.0.0", port: 0, isolatedHome: true, cwd: path.join(dir, "missing-cwd"), env: { CUSTOM_FLAG: "1" }, extraArgs: ["--extra"] } })
    let progressCalls = 0
    let destinationSeen = null
    const engine = new EngineManager({
      paths,
      getSettings: () => settings,
      logger,
      env: { ...process.env },
      install: async ({ paths: targetPaths, onProgress }) => {
        onProgress?.({ phase: "download", percent: 42 })
        progressCalls += 1
        const destination = path.join(targetPaths.engineBinDir, "opencode")
        fs.copyFileSync(template, destination)
        fs.chmodSync(destination, 0o755)
        destinationSeen = destination
        return { path: destination, version: "2.0.0" }
      },
    })
    try {
      const status = await engine.start()
      assert.equal(status.state, "running")
      assert.equal(status.binarySource, "managed")
      assert.ok(progressCalls >= 1)
      assert.ok(destinationSeen.endsWith("opencode"))
      assert.equal(fs.existsSync(paths.isolatedHome), true)
      const installed = await engine.install({})
      assert.equal(installed.version, "2.0.0")
    } finally {
      await engine.stop()
    }
    engine.state = "running"
    engine.baseUrl = null
    engine.password = "p"
    assert.equal(engine.connection(), null)
    engine.baseUrl = "http://127.0.0.1:1"
    engine.password = null
    assert.equal(engine.connection(), null)
    engine.password = "p"
    assert.deepEqual(engine.connection(), { baseUrl: "http://127.0.0.1:1", password: "p" })
    const oldPaths = createPaths(path.join(dir, "old-studio"))
    for (const item of [oldPaths.root, oldPaths.logsDir, oldPaths.engineDir, oldPaths.engineBinDir, oldPaths.engineDownloads]) ensureDir(item, 0o700)
    const oldSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing-old"), autoInstall: true, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const oldEngine = new EngineManager({ paths: oldPaths, getSettings: () => oldSettings, logger, env: { ...process.env }, install: async () => ({ path: template, version: "1.2.3" }) })
    await assert.rejects(oldEngine.start(), (error) => error.code === "engine_too_old")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager retries info polling after a non-OK startup response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-poll-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const script = path.join(dir, "poll-engine.cjs")
    const binary = path.join(dir, "poll-opencode")
    fs.writeFileSync(script, [
      'const http = require("node:http")',
      'if (process.argv.includes("--version")) { console.log("opencode 2.0.0"); process.exit(0) }',
      'const args = process.argv.slice(2)',
      'const host = args[args.indexOf("--hostname") + 1] || "127.0.0.1"',
      'const port = Number(args[args.indexOf("--port") + 1] || 0)',
      'let probes = 0',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/info") { probes += 1; if (probes === 1) { res.writeHead(503, { "content-type": "application/json" }); res.end("{}"); return } if (probes === 2) { res.writeHead(200, { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) }); res.write("{"); res.end("x".repeat(2 * 1024 * 1024)); return } res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })); return }',
      '  res.writeHead(404); res.end()',
      '})',
      'server.listen(port, host)',
    ].join("\n"))
    fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
    const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const engine = new EngineManager({ paths, getSettings: () => settings, logger, env: { ...process.env } })
    const originalFetch = globalThis.fetch
    let injected = false
    globalThis.fetch = async (url, options) => {
      if (!injected && String(url).endsWith("/api/info")) {
        injected = true
        return { ok: false, status: 503, body: { cancel() { throw new Error("cancel failed") } } }
      }
      return originalFetch(url, options)
    }
    try {
      const status = await engine.start()
      assert.equal(status.state, "running")
      assert.equal(injected, true)
    } finally {
      globalThis.fetch = originalFetch
      await engine.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager cancels startup when stop is requested", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-cancel-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], addSecret(secret) { this.secrets.push(secret) }, info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  try {
    const script = path.join(dir, "slow-engine.cjs")
    const binary = path.join(dir, "slow-opencode")
    fs.writeFileSync(script, [
      'const http = require("node:http")',
      'if (process.argv.includes("--version")) { console.log("opencode 2.0.0"); process.exit(0) }',
      'const args = process.argv.slice(2)',
      'const host = args[args.indexOf("--hostname") + 1] || "127.0.0.1"',
      'const port = Number(args[args.indexOf("--port") + 1] || 0)',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/info") { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.0.0" })) }, 500); return }',
      '  res.writeHead(404); res.end()',
      '})',
      'server.listen(port, host)',
    ].join("\n"))
    fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
    const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const engine = new EngineManager({ paths, getSettings: () => settings, logger, env: { ...process.env } })
    try {
      const startPromise = engine.start()
      const settled = startPromise.then(() => null, (error) => error)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const stopPromise = engine.stop()
      const error = await settled
      assert.equal(error.code, "cancelled")
      const status = await stopPromise
      assert.equal(status.state, "stopped")
    } finally {
      await engine.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("EngineManager serializes failing operations, reads log files and handles update fallbacks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-edge-"))
  const paths = createPaths(path.join(dir, "studio"))
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const logger = { secrets: [], messages: [], addSecret(secret) { this.secrets.push(secret) }, info(message) { this.messages.push(String(message)) }, warn() {}, error() {}, debug() {}, recent() { return [] } }
  const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: path.join(dir, "missing"), autoInstall: true, autoStart: false } })
  try {
    let attempts = 0
    const engine = new EngineManager({
      paths,
      getSettings: () => settings,
      logger,
      env: {},
      install: async () => {
        attempts += 1
        if (attempts === 1) throw new Error("first install failed")
        return { path: "/managed/opencode", version: "2.1.0" }
      },
    })
    const first = engine.install()
    const second = engine.install()
    await assert.rejects(first, (error) => error.code === "install_failed" && /first install failed/.test(error.message))
    assert.equal((await second).path, "/managed/opencode")
    fs.writeFileSync(paths.engineLog, "line-a\nline-b\n", { mode: 0o600 })
    assert.deepEqual(engine.logs(1), ["line-b"])
    const emptyFail = new EngineManager({
      paths,
      getSettings: () => settings,
      logger,
      env: {},
      install: async () => { throw new Error("") },
    })
    await assert.rejects(emptyFail.start(), (error) => error.code === "install_failed" && /Could not download OpenCode/.test(error.message))
    const updateEngine = new EngineManager({
      paths,
      getSettings: () => settings,
      logger,
      env: {},
      install: async () => { throw new Error("") },
    })
    await assert.rejects(updateEngine.update(), (error) => error.code === "update_failed" && /OpenCode update failed/.test(error.message))
    settings.engine.path = "/old/opencode"
    settings.engine.autoStart = false
    fs.mkdirSync(paths.settings, { recursive: true })
    const updateSaveFail = new EngineManager({
      paths,
      getSettings: () => settings,
      logger,
      env: {},
      install: async () => ({ path: "/new/opencode", version: "2.2.0" }),
    })
    const saved = await updateSaveFail.update()
    assert.equal(saved.path, "/new/opencode")
    assert.equal(settings.engine.path, "/new/opencode")
    assert.ok(logger.messages.some((line) => line.includes("engine.path switched to updated")))
    fs.rmSync(paths.settings, { recursive: true, force: true })
    const script = path.join(dir, "fake-engine.cjs")
    const binary = path.join(dir, "fake-opencode")
    fs.writeFileSync(script, fakeEngineSource)
    fs.writeFileSync(binary, "#!/bin/sh\nexec '" + process.execPath + "' '" + script + "' \"$@\"\n", { mode: 0o755 })
    const portServer = net.createServer()
    await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve))
    const fixedPort = portServer.address().port
    await new Promise((resolve) => portServer.close(resolve))
    const raw = mergeSettings(DEFAULT_SETTINGS, { engine: { path: binary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "", port: fixedPort, cwd: path.join(dir, "does-not-exist") } })
    raw.engine.env = undefined
    raw.engine.extraArgs = undefined
    const startedEngine = new EngineManager({ paths, getSettings: () => raw, logger, env: { PATH: process.env.PATH } })
    try {
      const [firstStarted, secondStarted] = await Promise.all([startedEngine.start(), startedEngine.start()])
      assert.equal(firstStarted.state, "running")
      assert.equal(secondStarted.state, "running")
      assert.equal(startedEngine.connection().baseUrl.startsWith("http://127.0.0.1:"), true)
    } finally {
      await startedEngine.stop()
    }
    const groupKillEngine = new EngineManager({ paths, getSettings: () => raw, logger, env: { PATH: process.env.PATH } })
    await groupKillEngine.start()
    const originalKill = process.kill
    try {
      process.kill = (pid, signal) => {
        if (pid < 0) throw new Error("group kill unavailable")
        return originalKill(pid, signal)
      }
      await groupKillEngine.stop()
    } finally {
      process.kill = originalKill
    }
    assert.equal(groupKillEngine.state, "stopped")
    const killCatchEngine = new EngineManager({ paths, getSettings: () => raw, logger, env: { PATH: process.env.PATH }, stopTimeoutMs: 50, forceKillTimeoutMs: 50 })
    await killCatchEngine.start()
    const killCatchChild = killCatchEngine.child
    const originalKillForCatch = process.kill
    try {
      process.kill = (pid, signal) => {
        if (pid < 0) throw new Error("group kill unavailable")
        return originalKillForCatch(pid, signal)
      }
      killCatchChild.kill = () => { throw new Error("child kill unavailable") }
      await killCatchEngine.stop()
    } finally {
      process.kill = originalKillForCatch
      try { originalKillForCatch(killCatchChild.pid, "SIGKILL") } catch { /* already gone */ }
    }
    assert.equal(killCatchEngine.state, "stopped")
    const winEngine = new EngineManager({ paths, getSettings: () => raw, logger, env: { PATH: process.env.PATH } })
    await winEngine.start()
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true })
      await winEngine.stop()
    } finally {
      if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor)
    }
    assert.equal(winEngine.state, "stopped")
    const ignoreTermSource = fakeEngineSource.replace(
      'process.on("SIGTERM", () => { console.log("engine-shutdown"); setTimeout(() => process.exit(0), 50) })',
      'process.on("SIGTERM", () => { console.log("ignoring-term") })',
    )
    const ignoreScript = path.join(dir, "ignore-term.cjs")
    const ignoreBinary = path.join(dir, "ignore-term-opencode")
    fs.writeFileSync(ignoreScript, ignoreTermSource)
    fs.writeFileSync(ignoreBinary, "#!/bin/sh\nexec '" + process.execPath + "' '" + ignoreScript + "' \"$@\"\n", { mode: 0o755 })
    const ignoreSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: ignoreBinary, autoInstall: false, autoStart: false, autoRestart: false, hostname: "127.0.0.1", port: 0 } })
    const forceEngine = new EngineManager({ paths, getSettings: () => ignoreSettings, logger, env: { PATH: process.env.PATH }, stopTimeoutMs: 100, forceKillTimeoutMs: 100 })
    await forceEngine.start()
    await forceEngine.stop()
    assert.equal(forceEngine.state, "stopped")
    const crashBinary = path.join(dir, "crash-opencode")
    fs.writeFileSync(crashBinary, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; exit 0; fi\nexit 3\n", { mode: 0o755 })
    const crashSettings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: crashBinary, autoInstall: false, autoStart: false, autoRestart: false } })
    const crashEngine = new EngineManager({ paths, getSettings: () => crashSettings, logger, env: {} })
    await assert.rejects(crashEngine.start(), /OpenCode exited during startup/)
    await crashEngine.stop()
    const checkEngine = new EngineManager({ paths, getSettings: () => settings, logger, env: {} })
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => { throw new Error("") }
      await assert.rejects(checkEngine.checkUpdate(), (error) => error.code === "update_check_failed" && /Could not check for updates/.test(error.message))
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
