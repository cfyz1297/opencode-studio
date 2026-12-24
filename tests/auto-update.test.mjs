import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AutoUpdater } from "../src/server/auto-updater.mjs"
import { EngineManager } from "../src/server/engine.mjs"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"
import { DEFAULT_SETTINGS, sanitizeSettingsPatch, applySettingsInPlace, mergeSettings, saveSettings } from "../src/server/settings.mjs"

function silentLogger() {
  const lines = []
  return { lines, info: (line) => lines.push("info " + line), warn: (line) => lines.push("warn " + line) }
}

function fakeEngine(overrides = {}) {
  return {
    state: "running",
    updating: false,
    checkCalls: 0,
    updateCalls: 0,
    updateError: null,
    connection() { return { baseUrl: "http://127.0.0.1:1234", password: "secret" } },
    async checkUpdate() { this.checkCalls++; return { updateAvailable: true, current: "2.6.6", latest: "2.6.7" } },
    async update() { this.updateCalls++; if (this.updateError) throw this.updateError; return { version: "2.6.7" } },
    ...overrides,
  }
}

const settings = (updates = {}) => ({ updates: { autoUpdate: true, ...updates } })

test("settings expose autoUpdate and keep object identity when patched", () => {
  assert.equal(DEFAULT_SETTINGS.updates.autoUpdate, true)
  assert.equal(sanitizeSettingsPatch({ updates: { autoUpdate: false } }).updates.autoUpdate, false)
  const target = mergeSettings(DEFAULT_SETTINGS, {})
  const reference = target
  applySettingsInPlace(target, mergeSettings(target, { updates: { autoUpdate: false }, engine: { autoStart: false } }))
  assert.equal(target, reference)
  assert.equal(reference.updates.autoUpdate, false)
  assert.equal(reference.engine.autoStart, false)
})

test("auto-updater installs a new OpenCode release when the engine is idle", async () => {
  const engine = fakeEngine()
  const logger = silentLogger()
  const updater = new AutoUpdater({ engine, getSettings: () => settings(), logger, activeSessionCheck: async () => [] })
  const result = await updater.runOnce()
  assert.equal(result.action, "updated")
  assert.equal(result.version, "2.6.7")
  assert.equal(engine.checkCalls, 1)
  assert.equal(engine.updateCalls, 1)
  assert.ok(logger.lines.some((line) => line.includes("auto-updating OpenCode 2.6.6 -> 2.6.7")))
})

test("auto-updater waits when a session is active and reports busy sessions", async () => {
  const engine = fakeEngine()
  const updater = new AutoUpdater({ engine, getSettings: () => settings(), logger: silentLogger(), activeSessionCheck: async () => ["ses_1"] })
  const result = await updater.runOnce()
  assert.equal(result.action, "busy-sessions")
  assert.equal(result.sessions, 1)
  assert.equal(engine.updateCalls, 0)
  assert.ok(result.nextDelayMs >= 60_000)
})

test("auto-updater queries /api/session/active with engine credentials", async () => {
  const engine = fakeEngine()
  const requests = []
  const fetchImpl = async (url, options) => {
    requests.push({ url, options })
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const updater = new AutoUpdater({ engine, getSettings: () => settings(), logger: silentLogger(), fetchImpl })
  const result = await updater.runOnce()
  assert.equal(result.action, "updated")
  assert.equal(requests[0].url, "http://127.0.0.1:1234/api/session/active")
  assert.match(requests[0].options.headers.authorization, /^Basic /)
})

test("auto-updater skips when up to date, disabled or engine is not ready", async () => {
  const upToDate = fakeEngine({ checkUpdate: async () => ({ updateAvailable: false, current: "2.6.7", latest: "2.6.7" }) })
  let updater = new AutoUpdater({ engine: upToDate, getSettings: () => settings(), logger: silentLogger(), activeSessionCheck: async () => [] })
  assert.equal((await updater.runOnce()).action, "up-to-date")

  const disabledEngine = fakeEngine()
  updater = new AutoUpdater({ engine: disabledEngine, getSettings: () => settings({ autoUpdate: false }), logger: silentLogger(), activeSessionCheck: async () => [] })
  assert.equal((await updater.runOnce()).action, "disabled")
  assert.equal(disabledEngine.checkCalls, 0)

  const startingEngine = fakeEngine({ state: "starting" })
  updater = new AutoUpdater({ engine: startingEngine, getSettings: () => settings(), logger: silentLogger(), activeSessionCheck: async () => [] })
  assert.equal((await updater.runOnce()).action, "engine-not-ready")
  assert.equal(startingEngine.checkCalls, 0)
})

test("auto-updater reports errors without throwing and schedules a retry", async () => {
  const engine = fakeEngine({ updateError: new Error("checksum mismatch") })
  const logger = silentLogger()
  const updater = new AutoUpdater({ engine, getSettings: () => settings(), logger, activeSessionCheck: async () => [] })
  const result = await updater.runOnce()
  assert.equal(result.action, "error")
  assert.match(result.error, /checksum mismatch/)
  assert.ok(result.nextDelayMs > 0)
  assert.ok(logger.lines.some((line) => line.includes("auto-update failed")))
})

test("auto-updater handles scheduler edge branches and missing metadata", async () => {
  const logger = silentLogger()
  const noVersionEngine = fakeEngine({ checkUpdate: async () => ({ updateAvailable: true, latest: "2.6.7" }), update: async () => ({}) })
  const updater = new AutoUpdater({ engine: noVersionEngine, getSettings: () => ({ updates: { autoUpdate: true } }), logger: null, activeSessionCheck: async () => [] })
  const result = await updater.runOnce()
  assert.equal(result.action, "updated")
  assert.equal(result.version, "2.6.7")
  assert.equal(result.previous, null)
  const noSettings = new AutoUpdater({ engine: fakeEngine(), getSettings: () => null, logger, activeSessionCheck: async () => [] })
  assert.equal((await noSettings.runOnce()).action, "disabled")
  noSettings.kick()
  const stoppedUpdater = new AutoUpdater({ engine: fakeEngine(), getSettings: () => ({ updates: { autoUpdate: true } }), logger, activeSessionCheck: async () => [] })
  stoppedUpdater.kick()
  assert.equal(stoppedUpdater.timer, null)
  let resolveCheck
  const slowEngine = fakeEngine({ checkUpdate: () => new Promise((resolve) => { resolveCheck = resolve }) })
  const slowUpdater = new AutoUpdater({ engine: slowEngine, getSettings: () => ({ updates: { autoUpdate: true } }), logger, activeSessionCheck: async () => [], initialDelayMs: 5, intervalMs: 1000 })
  slowUpdater.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  slowUpdater.stop()
  resolveCheck({ updateAvailable: false, current: "2.6.7", latest: "2.6.7" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const busyUpdater = new AutoUpdater({ engine: fakeEngine(), getSettings: () => ({ updates: { autoUpdate: true } }), logger, activeSessionCheck: async () => [], initialDelayMs: 5, intervalMs: 50 })
  busyUpdater.running = true
  busyUpdater.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  busyUpdater.stop()
})

function engineFixture(install) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-engine-"))
  const paths = createPaths(path.join(dir, "studio"))
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const current = mergeSettings(DEFAULT_SETTINGS, { engine: { path: "/custom/opencode", autoStart: true, autoInstall: false } })
  saveSettings(paths, current)
  const engine = new EngineManager({ paths, getSettings: () => current, logger: silentLogger(), env: {}, install })
  let starts = 0
  engine.stop = async () => { engine.state = "stopped" }
  engine.start = async () => { starts++; engine.state = "running"; return engine.status() }
  engine.state = "running"
  return { dir, paths, settings: current, engine, starts: () => starts }
}

test("EngineManager.update points a custom engine.path at the installed managed binary", async () => {
  const fixture = engineFixture(async ({ paths, onProgress }) => {
    onProgress?.({ phase: "download", percent: 50 })
    return { path: path.join(paths.engineBinDir, "opencode"), version: "2.6.7", asset: "opencode-linux-arm64.tar.gz" }
  })
  try {
    const result = await fixture.engine.update()
    const managed = path.join(fixture.paths.engineBinDir, "opencode")
    assert.equal(result.version, "2.6.7")
    assert.equal(fixture.settings.engine.path, managed)
    assert.equal(JSON.parse(fs.readFileSync(fixture.paths.settings, "utf8")).engine.path, managed)
    assert.equal(fixture.starts(), 1)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("auto-updater covers repeated start, kick guards, update metadata and plain errors", async () => {
  const logger = silentLogger()
  const active = new AutoUpdater({ engine: fakeEngine(), getSettings: () => null, logger, activeSessionCheck: async () => [] })
  active.start()
  active.start()
  active.kick()
  active.stop()
  const disabled = new AutoUpdater({ engine: fakeEngine(), getSettings: () => ({ updates: { autoUpdate: false } }), logger, activeSessionCheck: async () => [] })
  disabled.start()
  disabled.kick()
  disabled.stop()
  const statusVersion = new AutoUpdater({
    engine: fakeEngine({ checkUpdate: async () => ({ updateAvailable: true, current: "2.6.6", latest: "2.6.7" }), update: async () => ({ status: { version: "2.6.7" } }) }),
    getSettings: () => ({ updates: { autoUpdate: true } }),
    logger,
    activeSessionCheck: async () => [],
  })
  const updated = await statusVersion.runOnce()
  assert.equal(updated.version, "2.6.7")
  const noCurrent = new AutoUpdater({
    engine: fakeEngine({ checkUpdate: async () => ({ updateAvailable: true, latest: "2.6.7" }), update: async () => ({}) }),
    getSettings: () => ({ updates: { autoUpdate: true } }),
    logger,
    activeSessionCheck: async () => [],
  })
  assert.equal((await noCurrent.runOnce()).version, "2.6.7")
  const plainError = new AutoUpdater({
    engine: fakeEngine({ checkUpdate: async () => { throw "plain failure" } }),
    getSettings: () => ({ updates: { autoUpdate: true } }),
    logger,
    activeSessionCheck: async () => [],
  })
  const failed = await plainError.runOnce()
  assert.equal(failed.error, "plain failure")
  let rejectCheck
  const slowReject = new AutoUpdater({
    engine: fakeEngine({ checkUpdate: () => new Promise((resolve, reject) => { rejectCheck = reject }) }),
    getSettings: () => ({ updates: { autoUpdate: true } }),
    logger,
    activeSessionCheck: async () => [],
    initialDelayMs: 5,
    intervalMs: 1000,
    retryDelayMs: 1000,
  })
  slowReject.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  slowReject.stop()
  rejectCheck(new Error("late failure"))
  await new Promise((resolve) => setTimeout(resolve, 20))
})

test("auto-updater constructor defaults keep disabled checks harmless", async () => {
  const updater = new AutoUpdater({ engine: fakeEngine(), getSettings: () => ({ updates: { autoUpdate: false } }) })
  assert.equal(updater.initialDelayMs, 8000)
  assert.equal(updater.intervalMs, 6 * 60 * 60 * 1000)
  assert.equal(updater.retryDelayMs, 15 * 60 * 1000)
  assert.equal(updater.activeSessionCheck, null)
  assert.equal((await updater.runOnce()).action, "disabled")
  const kickUpdater = new AutoUpdater({ engine: fakeEngine(), getSettings: () => ({ updates: { autoUpdate: true } }), activeSessionCheck: async () => [], initialDelayMs: 100000, intervalMs: 100000 })
  kickUpdater.start()
  kickUpdater.kick()
  assert.notEqual(kickUpdater.timer, null)
  kickUpdater.stop()
})

test("auto-updater handles unknown active sessions and failing schedule cycles", async () => {
  const engine = fakeEngine({ connection: null })
  const updater = new AutoUpdater({ engine, getSettings: () => settings(), logger: silentLogger(), fetchImpl: async () => ({ ok: true, json: async () => ({ data: {} }) }), initialDelayMs: 100000 })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  engine.connection = () => ({})
  assert.equal((await updater.runOnce()).action, "active-unknown")
  engine.connection = () => ({ baseUrl: "http://127.0.0.1:1234", password: "secret" })
  updater.fetchImpl = async () => ({ ok: false, json: async () => ({}) })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => ({ ok: true, json: async () => ({ data: null }) })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => { throw new Error("network down") }
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.activeSessionCheck = async () => { engine.state = "stopped"; return [] }
  assert.equal((await updater.runOnce()).action, "engine-not-ready")
  engine.state = "running"
  let settingsCalls = 0
  const throwingUpdater = new AutoUpdater({
    engine,
    getSettings: () => {
      settingsCalls += 1
      if (settingsCalls === 1) throw new Error("settings unavailable")
      return settings({ autoUpdate: false })
    },
    logger: silentLogger(),
    initialDelayMs: 1,
    retryDelayMs: 5,
    intervalMs: 1000,
  })
  throwingUpdater.start()
  await new Promise((resolve) => setTimeout(resolve, 25))
  throwingUpdater.stop()
  assert.ok(settingsCalls >= 2)
})

test("EngineManager.update restarts the old engine when an update fails", async () => {
  const fixture = engineFixture(async () => { throw new Error("download interrupted") })
  try {
    await assert.rejects(fixture.engine.update(), /download interrupted/)
    assert.equal(fixture.engine.state, "running")
    assert.equal(fixture.starts(), 1)
    assert.equal(fixture.settings.engine.path, "/custom/opencode")
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("EngineManager.update skips path switching and restart when unnecessary", async () => {
  const fixture = engineFixture(async ({ paths }) => ({ path: path.join(paths.engineBinDir, "opencode"), version: "2.6.7" }))
  try {
    fixture.settings.engine.path = path.join(fixture.paths.engineBinDir, "opencode")
    fixture.settings.engine.autoStart = false
    fixture.engine.state = "stopped"
    const result = await fixture.engine.update()
    assert.equal(result.version, "2.6.7")
    assert.equal(result.status.state, "stopped")
    assert.equal(fixture.starts(), 0)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("EngineManager.update reports restart failure and handles installs without a path", async () => {
  const fixture = engineFixture(async () => ({ version: "2.6.7" }))
  try {
    fixture.engine.start = async () => { throw new Error("start broke") }
    const result = await fixture.engine.update()
    assert.equal(result.version, "2.6.7")
    assert.match(fixture.engine.lastError, /start broke/)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
