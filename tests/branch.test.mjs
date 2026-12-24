import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { loadOrCreateMasterKey, encryptJson } from "../src/server/crypto-util.mjs"
import { ConnectionStore } from "../src/server/connections.mjs"
import { DEFAULT_SETTINGS, loadSettings, mergeSettings, sanitizeSettingsPatch, updateSettings } from "../src/server/settings.mjs"
import { Logger } from "../src/server/logger.mjs"
import { buildDiagnostics, formatDiagnosticsText } from "../src/server/diagnostics.mjs"
import { AutoUpdater } from "../src/server/auto-updater.mjs"
import { createBackup, deleteBackup, listBackups, readBackup, restoreBackup } from "../src/server/backup.mjs"
import { encryptWithPassphrase } from "../src/server/crypto-util.mjs"
import { compareVersions, extractOpencodeVersion, parseVersion } from "../src/shared/versions.mjs"
import { initialFormAnswer, isFieldVisible, safeExternalUrl, validateFormAnswer, withCustomMultiselect } from "../src/shared/forms.mjs"
import { parseUnifiedDiff, diffStats } from "../src/shared/diff.mjs"

test("version helpers cover empty, prerelease and object comparisons", () => {
  assert.equal(parseVersion(null), null)
  assert.equal(parseVersion(""), null)
  assert.equal(parseVersion("1.2"), null)
  assert.deepEqual(parseVersion("v1.2.3-rc.1"), { major: 1, minor: 2, patch: 3, prerelease: "rc.1" })
  assert.equal(compareVersions(null, null), 0)
  assert.equal(compareVersions(null, "1.0.0"), -1)
  assert.equal(compareVersions("1.0.0", null), 1)
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0)
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1)
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1)
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0-rc.2"), -1)
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.1"), 1)
  assert.equal(compareVersions({ major: 2, minor: 0, patch: 0, prerelease: "" }, { major: 2, minor: 0, patch: 1, prerelease: "" }), -1)
  assert.equal(compareVersions({ major: 2, minor: 0, patch: 1, prerelease: "" }, { major: 2, minor: 0, patch: 0, prerelease: "" }), 1)
  assert.equal(extractOpencodeVersion("no version here"), null)
  assert.equal(extractOpencodeVersion("opencode v1.2.3-rc.1"), "1.2.3-rc.1")
})

test("form validators cover hidden fields, every type branch and empty answers", () => {
  const fields = [{ key: "mode", type: "string" }]
  assert.equal(isFieldVisible({ key: "x", hidden: true }, fields, {}), false)
  assert.equal(isFieldVisible({ key: "x" }, fields, {}), true)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "eq", value: "a" }] }, fields, { mode: "a" }), true)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "eq", value: "a" }] }, fields, { mode: "b" }), false)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "eq", value: "a" }] }, fields, {}), false)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "eq", value: "a" }] }, [], { mode: "a" }), false)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "eq", value: "a" }] }, fields, { mode: ["a", "b"] }), true)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "neq", value: "a" }] }, fields, { mode: ["a"] }), false)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "neq", value: "a" }] }, fields, { mode: "b" }), true)
  assert.equal(isFieldVisible({ key: "x", when: [{ key: "mode", op: "gt", value: 1 }] }, fields, { mode: 2 }), false)
  const checks = [
    { key: "ext", type: "external", required: true },
    { key: "s", type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" },
    { key: "badPattern", type: "string", pattern: "[", required: false },
    { key: "email", type: "string", format: "email" },
    { key: "uri", type: "string", format: "uri" },
    { key: "n", type: "number", minimum: 1, maximum: 3 },
    { key: "i", type: "integer" },
    { key: "b", type: "boolean" },
    { key: "ms", type: "multiselect", minItems: 2, maxItems: 2 },
    { key: "req", type: "string", required: true },
  ]
  assert.equal(validateFormAnswer(checks, { s: 5 }).errors.s, "type")
  assert.equal(validateFormAnswer(checks, { s: "a" }).errors.s, "minLength")
  assert.equal(validateFormAnswer(checks, { s: "abcde" }).errors.s, "maxLength")
  assert.equal(validateFormAnswer(checks, { s: "AB" }).errors.s, "pattern")
  assert.equal(validateFormAnswer(checks, { badPattern: "anything" }).errors.badPattern, undefined)
  assert.equal(validateFormAnswer(checks, { email: "bad" }).errors.email, "format")
  assert.equal(validateFormAnswer(checks, { email: "a@b.co" }).errors.email, undefined)
  assert.equal(validateFormAnswer(checks, { uri: "not-uri" }).errors.uri, "format")
  assert.equal(validateFormAnswer(checks, { uri: "https://x.test" }).errors.uri, undefined)
  assert.equal(validateFormAnswer(checks, { n: "x" }).errors.n, "type")
  assert.equal(validateFormAnswer(checks, { n: 0 }).errors.n, "minimum")
  assert.equal(validateFormAnswer(checks, { n: 9 }).errors.n, "maximum")
  assert.equal(validateFormAnswer(checks, { i: 1.5 }).errors.i, "type")
  assert.equal(validateFormAnswer(checks, { b: "true" }).errors.b, "type")
  assert.equal(validateFormAnswer(checks, { b: true }).errors.b, undefined)
  assert.equal(validateFormAnswer(checks, { ms: "a" }).errors.ms, "type")
  assert.equal(validateFormAnswer(checks, { ms: [1] }).errors.ms, "type")
  assert.equal(validateFormAnswer(checks, { ms: [] }).errors.ms, "minItems")
  assert.equal(validateFormAnswer(checks, { ms: ["a", "b", "c"] }).errors.ms, "maxItems")
  assert.equal(validateFormAnswer(checks, { ms: ["a", "b"], req: "ok" }).ok, true)
  assert.equal(validateFormAnswer(checks, { req: "" }).errors.req, "required")
  assert.equal(validateFormAnswer([{ key: "x", type: "unknown", required: true }], {}).errors.x, "required")
  assert.deepEqual(initialFormAnswer([{ key: "e", type: "external", default: "x" }, { key: "m", type: "multiselect" }, { key: "b", type: "boolean" }, { key: "s", default: "v" }]), { m: [], b: false, s: "v" })
  assert.deepEqual(withCustomMultiselect(undefined, "bad", " x "), ["x"])
  assert.deepEqual(withCustomMultiselect([{ value: "a" }, null], ["a", 2, "b"], "   "), ["a"])
  assert.equal(safeExternalUrl(null), "")
  assert.equal(safeExternalUrl("  "), "")
  assert.equal(safeExternalUrl("ftp://x"), "")
  assert.equal(safeExternalUrl("https://example.com/a?b=1"), "https://example.com/a?b=1")
})

test("diff parser handles metadata, removed newline marker and empty stats", () => {
  const parsed = parseUnifiedDiff(String.fromCharCode(92) + " No newline at end of file" + String.fromCharCode(10) + "plain context line")
  assert.equal(parsed.lines[0].type, "meta")
  assert.equal(parsed.lines[1].type, "context")
  assert.deepEqual(diffStats(null), { additions: 0, deletions: 0, files: 0 })
  assert.deepEqual(diffStats([{ additions: "2", deletions: null }]), { additions: 2, deletions: 0, files: 1 })
  assert.deepEqual(parseUnifiedDiff(null).lines.length, 1)
})

test("logger rotates files, redacts secrets, accepts debug and reads memory fallback", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-logger-"))
  const paths = createPaths(dir)
  ensureDir(paths.logsDir, 0o700)
  const previousDebug = process.env.OPENCODE_STUDIO_DEBUG
  t.after(() => {
    if (previousDebug === undefined) delete process.env.OPENCODE_STUDIO_DEBUG
    else process.env.OPENCODE_STUDIO_DEBUG = previousDebug
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const logger = new Logger(paths, { quiet: true, maxBytes: 80 })
  assert.deepEqual(logger.recent(3), [])
  logger.addSecret("abc")
  logger.addSecret(42)
  logger.addSecret("secret-log-value")
  logger.addSecret("secret-log-value")
  const circular = {}
  circular.self = circular
  logger.info("hello secret-log-value\nline", circular)
  assert.match(logger.lines[0], /\[redacted\]/)
  assert.equal(logger.lines[0].includes("\n"), false)
  logger.warn("second " + "x".repeat(120))
  logger.error("third")
  process.env.OPENCODE_STUDIO_DEBUG = "1"
  logger.debug("debug line")
  assert.ok(logger.lines.some((line) => line.includes("DEBUG")))
  delete process.env.OPENCODE_STUDIO_DEBUG
  const before = logger.lines.length
  logger.debug("disabled debug")
  assert.equal(logger.lines.length, before)
  assert.ok(fs.existsSync(paths.logFile + ".1"))
  const recent = logger.recent(2)
  assert.equal(recent.length, 2)
  fs.rmSync(paths.logFile)
  assert.ok(logger.recent(2).length >= 1)
})

test("diagnostics report redacts secrets and formats enabled and disabled LAN", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-diag-"))
  try {
    const paths = createPaths(dir)
    for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir]) ensureDir(item, 0o700)
    const settings = mergeSettings(DEFAULT_SETTINGS, { lan: { enabled: true, port: 4780 } })
    const report = buildDiagnostics({
      appInfo: { name: "studio", version: "1.0.0" },
      paths,
      settings,
      engine: { status: () => ({ state: "running", version: "2.0.0", port: 9, pid: 10, binaryPath: "/bin/opencode", binarySource: "managed", lastError: "secret-value", updating: false, progress: null }), logs: () => ["engine secret-value line"] },
      connections: { list: () => [{ id: "c1", kind: "remote", name: "Remote", url: "http://example.test", api: "v1", passwordSet: true }] },
      auth: { listDevices: () => [{ id: "d1", name: "Phone", createdAt: 1, lastSeenAt: 2, ip: "127.0.0.1" }], listSessions: () => [1, 2] },
      lan: { enabled: true, listening: true, port: 4780, addresses: ["192.168.1.2"] },
      logger: { recent: () => ["studio secret-value line"] },
      extraSecrets: ["secret-value"],
    })
    assert.equal(report.engine.lastError, "[redacted]")
    assert.ok(report.logs.engine[0].includes("[redacted]"))
    assert.ok(report.logs.studio[0].includes("[redacted]"))
    const enabled = formatDiagnosticsText(report)
    assert.match(enabled, /LAN: enabled on port 4780/)
    assert.match(enabled, /Connections: Remote \(http:\/\/example.test\)/)
    const disabled = formatDiagnosticsText({ ...report, lan: null, connections: [], engine: { ...report.engine, state: "stopped", version: null, binaryPath: null, binarySource: null, lastError: null }, logs: { studio: [], engine: [] } })
    assert.match(disabled, /LAN: disabled/)
    assert.match(disabled, /binary: not found \(n\/a\)/)
    const noEnvReport = buildDiagnostics({
      appInfo: { name: "studio", version: "1.0.0" },
      paths,
      settings: { engine: {}, host: {}, lan: {}, updates: {} },
      engine: { status: () => ({ state: "stopped", version: null, port: null, pid: null, binaryPath: null, binarySource: null, lastError: null, updating: false, progress: null }), logs: () => [] },
      connections: { list: () => [] },
      auth: { listDevices: () => [], listSessions: () => [] },
      lan: { enabled: false, listening: false, port: 1 },
      logger: { recent: () => [] },
    })
    assert.match(formatDiagnosticsText(noEnvReport), /LAN: disabled/)
    assert.deepEqual(noEnvReport.logs.studio, [])
    const minimalReport = buildDiagnostics({
      appInfo: { name: "studio", version: "1.0.0" },
      paths,
      settings: { engine: { env: undefined }, host: {}, lan: {}, updates: {} },
      engine: { status: () => ({ state: "stopped", version: null, port: null, pid: null, binaryPath: null, binarySource: null, lastError: null, updating: false, progress: null }), logs: () => [] },
      connections: { list: () => [] },
      auth: { listDevices: () => [], listSessions: () => [] },
      logger: { recent: () => null },
    })
    assert.equal(minimalReport.lan, null)
    assert.deepEqual(minimalReport.logs.studio, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("ConnectionStore covers CRUD edge cases, resolution and backup replacement", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-conn-"))
  const paths = createPaths(dir)
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir]) ensureDir(item, 0o700)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const engine = {
    state: "stopped",
    password: "engine-pass",
    status() { return { state: this.state, baseUrl: this.state === "running" ? "http://127.0.0.1:1234" : null, version: this.state === "running" ? "2.0.0" : null, pid: 1, binaryPath: "/b", binarySource: "managed", lastError: null } },
    connection() { return this.state === "running" ? { baseUrl: "http://127.0.0.1:1234", password: this.password } : null },
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new ConnectionStore(paths, masterKey, engine, logger)
  assert.equal(store.list().length, 1)
  assert.equal(store.find("local").kind, "local")
  assert.equal(store.find("missing"), null)
  const added = await store.add({ url: "http://127.0.0.1:1" })
  assert.equal(added.name, "OpenCode server")
  assert.equal(added.username, "opencode")
  assert.equal(added.api, "auto")
  await assert.rejects(store.add({ url: "ftp://example.test" }), (error) => error.code === "invalid_url")
  await assert.rejects(store.update("missing", { name: "x" }), (error) => error.status === 404)
  const updated = await store.update(added.id, { name: " ", url: "http://127.0.0.1:2/", username: "", password: "pw", api: "v1" })
  assert.equal(updated.name, "OpenCode server")
  assert.equal(updated.url, "http://127.0.0.1:2")
  assert.equal(updated.username, "opencode")
  assert.equal(updated.passwordSet, true)
  assert.equal(updated.api, "v1")
  const cleared = await store.update(added.id, { clearPassword: true, password: "", api: "bogus" })
  assert.equal(cleared.passwordSet, false)
  assert.equal(cleared.api, "v1")
  await assert.rejects(store.update(added.id, { url: "javascript:alert(1)" }), (error) => error.code === "invalid_url")
  assert.equal((await store.test("local")).error, "not_running")
  engine.state = "running"
  assert.equal((await store.test("local")).ok, true)
  await assert.rejects(store.test("missing"), (error) => error.status === 404)
  engine.state = "stopped"
  assert.throws(() => store.resolve("local"), (error) => error.code === "engine_not_running")
  assert.equal(store.resolve(added.id).authHeader, null)
  assert.equal(store.resolve(added.id).isLocal, false)
  assert.equal(store.resolvedApi(added.id), "v1")
  assert.equal(store.resolvedApi("local"), "v2")
  assert.equal(store.resolvedApi("missing"), null)
  const auto = await store.add({ name: "Auto", url: "http://127.0.0.1:3", password: "pp" })
  assert.ok(store.resolve(auto.id).authHeader.startsWith("Basic "))
  assert.equal(store.resolvedApi(auto.id), null)
  await assert.rejects(store.test({ url: "ftp://bad" }), (error) => error.code === "invalid_url")
  const unreachable = await store.test({ url: "http://127.0.0.1:1", api: "v2" })
  assert.equal(unreachable.ok, false)
  await assert.rejects(store.detectAndSave("missing"), (error) => error.status === 404)
  engine.state = "running"
  assert.ok(store.resolve("local").authHeader.startsWith("Basic "))
  store.remove(added.id)
  assert.throws(() => store.remove(added.id), (error) => error.status === 404)
  store.replaceFromBackup([{ url: "ftp://bad" }, { id: "conn_keep", name: "Kept", url: "http://127.0.0.1:9", password: "x", api: "v1" }])
  assert.equal(store.list().length, 2)
  assert.equal(store.find("conn_keep").name, "Kept")
  store.replaceFromBackup("not-a-list")
  assert.equal(store.list().length, 1)
  fs.writeFileSync(paths.connections, "garbage")
  assert.equal(new ConnectionStore(paths, masterKey, engine, logger).list().length, 1)
  fs.writeFileSync(paths.connections, JSON.stringify(encryptJson(masterKey, { v: 1, connections: "bad" })))
  assert.equal(new ConnectionStore(paths, masterKey, engine, logger).list().length, 1)
})

test("AutoUpdater covers active-session failures, busy guard and timer lifecycle", async (t) => {
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const makeEngine = (overrides = {}) => ({
    state: "running",
    updating: false,
    checkCalls: 0,
    updateCalls: 0,
    connection() { return { baseUrl: "http://127.0.0.1:1234", password: "pw" } },
    async checkUpdate() { this.checkCalls += 1; return { updateAvailable: true, current: "2.0.0", latest: "2.1.0" } },
    async update() { this.updateCalls += 1; return { version: "2.1.0" } },
    ...overrides,
  })
  let settings = { updates: { autoUpdate: true } }
  const engine = makeEngine()
  const updater = new AutoUpdater({ engine, getSettings: () => settings, logger, fetchImpl: async () => new Response("no", { status: 500 }), activeSessionCheck: null })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => new Response(JSON.stringify({ data: "bad" }), { status: 200 })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => new Response(JSON.stringify({ data: null }), { status: 200 })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  const noConnectionEngine = makeEngine({ connection: () => null })
  const noConnectionUpdater = new AutoUpdater({ engine: noConnectionEngine, getSettings: () => ({ updates: { autoUpdate: true } }), logger, fetchImpl: async () => new Response(JSON.stringify({ data: {} }), { status: 200 }) })
  assert.equal((await noConnectionUpdater.runOnce()).action, "active-unknown")
  const noMethodEngine = makeEngine()
  delete noMethodEngine.connection
  const noMethodUpdater = new AutoUpdater({ engine: noMethodEngine, getSettings: () => ({ updates: { autoUpdate: true } }), logger: null, fetchImpl: async () => new Response(JSON.stringify({ data: {} }), { status: 200 }) })
  assert.equal((await noMethodUpdater.runOnce()).action, "active-unknown")
  const noLoggerBusy = new AutoUpdater({ engine: makeEngine(), getSettings: () => ({ updates: { autoUpdate: true } }), logger: null, activeSessionCheck: async () => ["s1"], fetchImpl: async () => new Response("{}", { status: 200 }) })
  assert.equal((await noLoggerBusy.runOnce()).action, "busy-sessions")
  const noLoggerError = new AutoUpdater({ engine: makeEngine({ checkUpdate: async () => { throw new Error("no logger error") } }), getSettings: () => ({ updates: { autoUpdate: true } }), logger: null, activeSessionCheck: async () => [] })
  assert.equal((await noLoggerError.runOnce()).action, "error")
  const noPasswordEngine = makeEngine({ connection: () => ({ baseUrl: "http://127.0.0.1:1" }) })
  let seenHeaders = null
  const noPasswordUpdater = new AutoUpdater({
    engine: noPasswordEngine,
    getSettings: () => ({ updates: { autoUpdate: true } }),
    logger,
    fetchImpl: async (_url, options) => { seenHeaders = options.headers; return new Response(JSON.stringify({ data: {} }), { status: 200 }) },
  })
  assert.equal((await noPasswordUpdater.runOnce()).action, "updated")
  assert.equal(seenHeaders.authorization, undefined)
  updater.fetchImpl = async () => { throw new Error("offline") }
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => new Response("{bad json", { status: 200 })
  assert.equal((await updater.runOnce()).action, "active-unknown")
  updater.fetchImpl = async () => new Response(JSON.stringify({ data: { s1: true } }), { status: 200 })
  assert.equal((await updater.runOnce()).action, "busy-sessions")
  updater.fetchImpl = async () => new Response(JSON.stringify({ data: {} }), { status: 200 })
  assert.equal((await updater.runOnce()).action, "updated")
  engine.updating = true
  assert.equal((await updater.runOnce()).action, "engine-not-ready")
  engine.updating = false
  const raced = makeEngine()
  const racing = new AutoUpdater({ engine: raced, getSettings: () => ({ updates: { autoUpdate: true } }), logger, activeSessionCheck: async () => { raced.state = "stopped"; return [] } })
  assert.equal((await racing.runOnce()).action, "engine-not-ready")
  updater.running = true
  assert.equal((await updater.runOnce()).action, "busy")
  updater.running = false
  engine.checkUpdate = async () => { throw new Error("network") }
  assert.equal((await updater.runOnce()).action, "error")
  settings = { updates: { autoUpdate: false } }
  assert.equal((await updater.runOnce()).action, "disabled")
  assert.equal((await new AutoUpdater({ engine: makeEngine({ state: "stopped" }), getSettings: () => ({ updates: { autoUpdate: true } }), logger, fetchImpl: async () => new Response(JSON.stringify({ data: {} }), { status: 200 }) }).runOnce()).action, "engine-not-ready")
  const timed = makeEngine({ checkUpdate: async function () { this.checkCalls += 1; return { updateAvailable: false, current: "2.0.0", latest: "2.0.0" } }, update: async () => ({ version: "2.0.0" }) })
  const timerUpdater = new AutoUpdater({ engine: timed, getSettings: () => ({ updates: { autoUpdate: true } }), logger, initialDelayMs: 5, intervalMs: 500, retryDelayMs: 20 })
  timerUpdater.stop()
  const rejectingTimer = new AutoUpdater({ engine: makeEngine(), getSettings: () => ({ updates: { autoUpdate: true } }), logger, initialDelayMs: 5, intervalMs: 500, retryDelayMs: 20 })
  rejectingTimer.runOnce = async () => { throw new Error("unexpected scheduler failure") }
  rejectingTimer.start()
  await new Promise((resolve) => setTimeout(resolve, 35))
  assert.ok(rejectingTimer.timer)
  rejectingTimer.stop()
  timerUpdater.start()
  let deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    if (timed.checkCalls >= 1) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(timed.checkCalls >= 1)
  timerUpdater.kick()
  timerUpdater.stop()
  timerUpdater.kick()
  settings = { updates: { autoUpdate: false } }
  timerUpdater.start()
  timerUpdater.kick()
  timerUpdater.stop()
  t.after(() => timerUpdater.stop())
})

test("backup error branches validate names, formats, passphrases and cleanup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-backup-branch-"))
  try {
    const paths = createPaths(dir)
    ensureDir(paths.root, 0o700)
    ensureDir(paths.backupsDir, 0o700)
    assert.throws(() => createBackup({ paths, appVersion: "1", settings: DEFAULT_SETTINGS, connections: { rawForBackup: () => [] }, passphrase: "short" }), (error) => error.code === "weak_passphrase")
    const backup = createBackup({ paths, appVersion: "1", settings: DEFAULT_SETTINGS, connections: { rawForBackup: () => [{ name: "c" }] }, passphrase: "long-passphrase" })
    assert.equal(listBackups(paths).length, 1)
    const secondBackup = createBackup({ paths, appVersion: "1", settings: DEFAULT_SETTINGS, connections: { rawForBackup: () => [] }, passphrase: "long-passphrase" })
    assert.equal(listBackups(paths).length, 2)
    fs.writeFileSync(path.join(paths.backupsDir, "ignore.txt"), "x")
    assert.equal(listBackups(paths).length, 2)
    assert.equal(readBackup(paths, backup.name).data.format, "opencode-studio-backup")
    assert.throws(() => readBackup(paths, "../escape.ocs.json"), (error) => error.code === "invalid_name")
    assert.throws(() => readBackup(paths, "bad name.ocs.json"), (error) => error.code === "invalid_name")
    assert.throws(() => readBackup(paths, null), (error) => error.code === "invalid_name")
    fs.writeFileSync(path.join(paths.backupsDir, "missing.ocs.json"), "{bad")
    assert.throws(() => readBackup(paths, "missing.ocs.json"), (error) => error.code === "invalid_backup")
    assert.throws(() => deleteBackup(paths, "absent.ocs.json"), (error) => error.code === "not_found")
    const data = readBackup(paths, backup.name).data
    let applied = null
    assert.throws(() => restoreBackup({ paths, data: {}, passphrase: "long-passphrase", apply: (value) => { applied = value } }), (error) => error.code === "invalid_backup")
    assert.throws(() => restoreBackup({ paths, data, passphrase: "wrong-passphrase", apply: (value) => { applied = value } }), (error) => error.code === "bad_passphrase")
    const noSettings = { format: "opencode-studio-backup", version: 1, encrypted: encryptWithPassphrase("long-passphrase", { connections: [] }) }
    assert.throws(() => restoreBackup({ paths, data: noSettings, passphrase: "long-passphrase", apply: (value) => { applied = value } }), (error) => error.code === "invalid_backup")
    const result = restoreBackup({ paths, data, passphrase: "long-passphrase", apply: (value) => { applied = value } })
    assert.equal(result.connections, 1)
    assert.ok(applied.settings)
    const noConnections = { format: "opencode-studio-backup", version: 1, encrypted: encryptWithPassphrase("long-passphrase", { settings: DEFAULT_SETTINGS, connections: "bad" }) }
    const noConnectionsResult = restoreBackup({ paths, data: noConnections, passphrase: "long-passphrase", apply: (value) => { applied = value } })
    assert.equal(noConnectionsResult.connections, 0)
    assert.equal(noConnectionsResult.createdAt, null)
    assert.throws(() => createBackup({ paths, appVersion: "1", settings: DEFAULT_SETTINGS, connections: { rawForBackup: () => [] }, passphrase: 123 }), (error) => error.code === "weak_passphrase")
    deleteBackup(paths, backup.name)
    deleteBackup(paths, secondBackup.name)
    assert.throws(() => deleteBackup(paths, "../bad.ocs.json"), (error) => error.code === "invalid_name")
    fs.rmSync(path.join(paths.backupsDir, "missing.ocs.json"))
    assert.equal(listBackups(paths).length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("settings updateSettings persists patches and keeps defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-settings-branch-"))
  try {
    const paths = createPaths(dir)
    for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir]) ensureDir(item, 0o700)
    const current = mergeSettings(DEFAULT_SETTINGS, {})
    const next = updateSettings(paths, current, { engine: { autoStart: false }, updates: { channel: "beta" } })
    assert.equal(next.engine.autoStart, false)
    assert.equal(loadSettings(paths).updates.channel, "beta")
    assert.equal(sanitizeSettingsPatch(null).engine, undefined)
    assert.equal(sanitizeSettingsPatch({ engine: { mode: "managed", port: 10, cwd: " /tmp ", env: "bad" }, host: { allowedHosts: ["ok.test", "bad host"] } }).host.allowedHosts[0], "ok.test")
    assert.equal("engine" in sanitizeSettingsPatch([]), false)
    writeJsonAtomic(paths.settings, { engine: { mode: "auto" } }, 0o600)
    assert.equal(loadSettings(paths).engine.mode, "auto")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
