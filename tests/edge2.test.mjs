import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, removeIfExists, writeFileAtomic, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { DEFAULT_SETTINGS, applySettingsInPlace, mergeSettings, sanitizeSettingsPatch, updateSettings } from "../src/server/settings.mjs"
import { validateFormAnswer, initialFormAnswer, withCustomMultiselect, safeExternalUrl } from "../src/shared/forms.mjs"
import { Logger } from "../src/server/logger.mjs"
import { decryptJson, decryptWithPassphrase, encryptJson, loadOrCreateMasterKey, safeEqual } from "../src/server/crypto-util.mjs"
import { ConnectionStore, basicAuthHeader, isBlockedHost, normalizeServerUrl, probeServer } from "../src/server/connections.mjs"
import { AuthService, RateLimiter } from "../src/server/auth.mjs"
import { createBackup, listBackups, readBackup, restoreBackup } from "../src/server/backup.mjs"

test("settings sanitize covers invalid, boundary and filtered patch values", () => {
  assert.deepEqual(sanitizeSettingsPatch(null), {})
  assert.deepEqual(sanitizeSettingsPatch([]), {})
  assert.deepEqual(sanitizeSettingsPatch("x"), {})
  const sanitized = sanitizeSettingsPatch({
    engine: {
      mode: "bogus",
      path: "bad\u0000path",
      hostname: "0.0.0.0",
      port: 70000.9,
      cwd: " /tmp ",
      autoInstall: false,
      autoStart: true,
      autoRestart: false,
      isolatedHome: true,
      env: { GOOD: "x", BAD: 1, "bad-key": "x" },
      extraArgs: ["--a", 5, "x".repeat(600)],
    },
    host: { port: -5, openBrowser: false, publicUrl: "ftp://bad", allowedHosts: ["ok.test", "bad host", 5] },
    lan: { enabled: false, port: 80 },
    updates: { checkOnStart: true, autoUpdate: false, channel: "bad channel", repository: "badrepo", termuxRepository: "ok/repo" },
  })
  assert.deepEqual(sanitized.engine, {
    port: 65535,
    cwd: "/tmp",
    autoInstall: false,
    autoStart: true,
    autoRestart: false,
    isolatedHome: true,
    env: { GOOD: "x" },
    extraArgs: ["--a"],
  })
  assert.deepEqual(sanitized.host, { port: 0, openBrowser: false, allowedHosts: ["ok.test"] })
  assert.deepEqual(sanitized.lan, { enabled: false, port: 1024 })
  assert.deepEqual(sanitized.updates, { checkOnStart: true, autoUpdate: false, termuxRepository: "ok/repo" })
  assert.deepEqual(sanitizeSettingsPatch({ engine: [], host: [], lan: [], updates: [] }), {})
  assert.deepEqual(sanitizeSettingsPatch({ engine: { env: [] }, host: { publicUrl: "   " }, updates: { channel: "beta", repository: "a/b" } }), {
    engine: {},
    host: { publicUrl: "" },
    updates: { channel: "beta", repository: "a/b" },
  })
  assert.equal(sanitizeSettingsPatch({ host: { publicUrl: "https://Example.test/path///" } }).host.publicUrl, "https://example.test/path")
  assert.deepEqual(sanitizeSettingsPatch({ host: { publicUrl: "http://[" } }).host, {})
  assert.equal(sanitizeSettingsPatch({ engine: { path: 5 } }).engine.path, undefined)
  assert.deepEqual(sanitizeSettingsPatch({ engine: { extraArgs: [] } }).engine.extraArgs, [])
})

test("forms logger and crypto cover remaining defensive branches", () => {
  const fields = [
    { key: "m", type: "multiselect", minItems: 1, maxItems: 2 },
    { key: "n", type: "number", minimum: 1, maximum: 2 },
    { key: "u", type: "unknown", required: true },
  ]
  assert.equal(validateFormAnswer(fields, { m: ["a"], n: 1, u: "x" }).ok, true)
  assert.equal(validateFormAnswer(fields, { m: ["a", "b", "c"], n: 1, u: "x" }).errors.m, "maxItems")
  assert.equal(validateFormAnswer(fields, { n: 1, u: "x" }).errors.m, undefined)
  assert.equal(validateFormAnswer([{ key: "m2", type: "multiselect", minItems: 2 }], { m2: ["a"] }).errors.m2, "minItems")
  assert.equal(validateFormAnswer([{ key: "m3", type: "multiselect", minItems: 2 }], { m3: [] }).errors.m3, "minItems")
  assert.equal(validateFormAnswer(fields, { m: ["a"], n: 0, u: "x" }).errors.n, "minimum")
  assert.equal(validateFormAnswer(fields, { m: ["a"], n: 1, u: "x", extra: "y" }).ok, true)
  assert.deepEqual(withCustomMultiselect([{ value: "a" }], ["a"], null), ["a"])
  assert.deepEqual(initialFormAnswer([{ key: "empty", type: "string" }]), {})
  assert.equal(safeExternalUrl(42), "")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge2-log-"))
  try {
    const paths = createPaths(dir)
    ensureDir(paths.logsDir, 0o700)
    const logger = new Logger(paths, { quiet: true })
    logger.lines = Array.from({ length: 2005 }, (_, index) => "line-" + index)
    logger.info("trim-lines")
    assert.equal(logger.lines.length, 2000)
    const loud = new Logger(paths, { quiet: false, maxBytes: 10 * 1024 * 1024 })
    const originalOut = process.stdout.write
    const originalErr = process.stderr.write
    try {
      process.stdout.write = () => { throw new Error("closed stdout") }
      process.stderr.write = () => { throw new Error("closed stderr") }
      loud.info("info survives closed stream")
      loud.error("error survives closed stream")
    } finally {
      process.stdout.write = originalOut
      process.stderr.write = originalErr
    }
    const keyFile = path.join(dir, "master.key")
    const key = loadOrCreateMasterKey(keyFile)
    const firstText = fs.readFileSync(keyFile, "utf8")
    assert.deepEqual(loadOrCreateMasterKey(keyFile), key)
    assert.equal(fs.readFileSync(keyFile, "utf8"), firstText)
    assert.throws(() => decryptJson(key, { v: 2, iv: "", tag: "", data: "" }), /Unsupported/)
    assert.throws(() => decryptWithPassphrase("pw", { v: 2, kdf: "scrypt" }), /Unsupported/)
    assert.throws(() => decryptWithPassphrase("pw", { v: 1, kdf: "bcrypt" }), /Unsupported/)
    assert.throws(() => decryptJson(key, null), /Unsupported/)
    assert.throws(() => decryptWithPassphrase("pw", null), /Unsupported/)
    assert.equal(safeEqual("a", "bb"), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("fsutil survives filesystem call failures", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge2-fs-"))
  const originalChmod = fs.chmodSync
  const originalFchmod = fs.fchmodSync
  const originalRm = fs.rmSync
  try {
    fs.chmodSync = () => { throw new Error("chmod not supported") }
    ensureDir(path.join(dir, "nested"), 0o700)
    fs.chmodSync = originalChmod
    fs.fchmodSync = () => { throw new Error("fchmod not supported") }
    writeFileAtomic(path.join(dir, "atomic.txt"), "data", 0o600)
    fs.fchmodSync = originalFchmod
    fs.rmSync = () => { throw new Error("rm not supported") }
    removeIfExists(path.join(dir, "absent"))
  } finally {
    fs.chmodSync = originalChmod
    fs.fchmodSync = originalFchmod
    fs.rmSync = originalRm
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("ConnectionStore add/update/replace handle defaults and malformed entries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge2-conn-"))
  const paths = createPaths(dir)
  let validServer = null
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir]) ensureDir(item, 0o700)
  try {
    const masterKey = loadOrCreateMasterKey(paths.masterKey)
    const engine = { status: () => ({ state: "stopped", baseUrl: null, version: null, pid: null, binaryPath: null, binarySource: null, lastError: null }), connection: () => null }
    const warnings = []
    const logger = { info() {}, warn(message) { warnings.push(message) }, error() {}, debug() {} }
    const store = new ConnectionStore(paths, masterKey, engine, logger)
    const added = await store.add({ url: "http://127.0.0.1:7", password: 123, api: "v9", name: "" })
    assert.match(added.id, /^conn_/)
    assert.equal(added.name, "OpenCode server")
    assert.equal(added.username, "opencode")
    assert.equal(added.api, "auto")
    assert.equal(added.passwordSet, false)
    const updated = await store.update(added.id, { name: " ", username: "", password: "", clearPassword: false, api: "auto" })
    assert.equal(updated.name, "OpenCode server")
    assert.equal(updated.username, "opencode")
    assert.equal(updated.api, "auto")
    store.replaceFromBackup([
      null,
      {},
      { url: "http://127.0.0.1:5" },
      { id: "conn_ok", url: "http://127.0.0.1:6", name: "", username: "", password: 5, api: "v1", createdAt: "bad" },
    ])
    assert.equal(store.list().length, 3)
    const generated = store.list().find((item) => item.url === "http://127.0.0.1:5")
    assert.equal(generated.name, "OpenCode server")
    assert.equal(generated.api, "auto")
    assert.equal(generated.passwordSet, false)
    const kept = store.find("conn_ok")
    assert.equal(kept.name, "OpenCode server")
    assert.equal(kept.username, "opencode")
    assert.equal(kept.api, "v1")
    assert.equal(store.rawForBackup().length, 2)
    await assert.rejects(store.update("conn_missing", { name: "x" }), (error) => error.status === 404)
    writeJsonAtomic(paths.connections, encryptJson(masterKey, { connections: "not-an-array" }), 0o600)
    const reloaded = new ConnectionStore(paths, masterKey, engine, logger)
    assert.equal(reloaded.list().length, 1)
    writeJsonAtomic(paths.connections, encryptJson(masterKey, { connections: [{ id: "conn_manual", name: "Old", url: "http://127.0.0.1:8", username: "u", password: "p", createdAt: 1, updatedAt: 1 }] }), 0o600)
    const manualStore = new ConnectionStore(paths, masterKey, engine, logger)
    assert.equal(manualStore.list().find((item) => item.id === "conn_manual").api, "auto")
    const longName = await manualStore.update("conn_manual", { name: "x".repeat(100) })
    assert.equal(longName.name.length, 80)
    assert.equal(manualStore.resolve("conn_manual").api, null)
    assert.equal(manualStore.resolvedApi("conn_manual"), null)
    assert.throws(() => manualStore.resolve("local"), (error) => error.status === 503)
    assert.throws(() => manualStore.resolve("missing"), (error) => error.status === 404)
    validServer = http.createServer((req, res) => {
      if (req.url === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ version: "2.0.0", hostname: "h", pid: 1 }))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise((resolve) => validServer.listen(0, "127.0.0.1", resolve))
    const validUrl = "http://127.0.0.1:" + validServer.address().port
    const mismatch = await manualStore.test({ url: validUrl, api: "v1" })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.error, "api_mismatch")
    const autoAdded = await manualStore.add({ url: validUrl, name: "Auto", api: "auto" })
    const detected = await manualStore.detectAndSave(autoAdded.id)
    assert.equal(detected.ok, true)
    assert.equal(detected.api, "v2")
    assert.equal(manualStore.find(autoAdded.id).api, "v2")
    assert.equal(manualStore.resolve(autoAdded.id).api, "v2")
    assert.equal(manualStore.find("missing"), null)
    assert.equal(manualStore.resolvedApi("missing"), null)
    assert.equal(manualStore.resolvedApi("local"), "v2")
    assert.deepEqual(await manualStore.test("local"), { ok: false, error: "not_running", api: "v2", url: null })
    const runningLocal = new ConnectionStore(paths, masterKey, { status: () => ({ state: "running", version: "2.0.0", baseUrl: "http://127.0.0.1:4096" }) }, logger)
    assert.equal((await runningLocal.test("local")).ok, true)
    const cleared = await manualStore.update("conn_manual", { clearPassword: true, url: "http://127.0.0.1:9", username: "" })
    assert.equal(cleared.passwordSet, false)
    assert.equal(cleared.url, "http://127.0.0.1:9")
    assert.equal(cleared.username, "opencode")
    await assert.rejects(manualStore.test("missing-connection"), (error) => error.status === 404)
    await assert.rejects(manualStore.detectAndSave("missing-connection"), (error) => error.status === 404)
    manualStore.replaceFromBackup(null)
    manualStore.replaceFromBackup([{ url: "http://127.0.0.1:10", password: 7, api: "bad", username: 5, name: 9 }])
    assert.equal(manualStore.list().length, 2)
  } finally {
    validServer?.closeAllConnections?.()
    validServer?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("probeServer covers auth, redirect, empty JSON, v2 fallback and unreachable outcomes", async (t) => {
  let mode = "emptyjson"
  const server = http.createServer((req, res) => {
    const send = (status, body, headers = { "content-type": "application/json" }) => {
      res.writeHead(status, headers)
      res.end(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body))
    }
    if (mode === "redirect") return send(302, "", { location: "http://example.test/x" })
    if (mode === "auth") return send(401, {})
    if (req.url === "/api/info") {
      if (mode === "infoauth") return send(401, {})
      if (mode === "emptyjson") return send(200, "")
      if (mode === "v2") return send(200, { version: "2.0.0", urls: [] })
      if (mode === "v1") return send(200, "plain", {})
      return send(404, {})
    }
    if (req.url === "/global/health") {
      if (mode === "v1") return send(200, { healthy: true })
      if (mode === "infoauth") return send(404, {})
      return send(200, "plain", { "content-type": "text/plain" })
    }
    send(404, {})
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const base = "http://127.0.0.1:" + server.address().port
  assert.equal((await probeServer({ url: base, timeoutMs: 500 })).error, "unreachable_or_not_opencode")
  mode = "v2"
  const v2 = await probeServer({ url: base, password: "pw", timeoutMs: 500 })
  assert.equal(v2.api, "v2")
  assert.equal(v2.version, "2.0.0")
  assert.equal(v2.hostname, null)
  mode = "redirect"
  assert.equal((await probeServer({ url: base, timeoutMs: 500 })).error, "redirected")
  mode = "auth"
  assert.equal((await probeServer({ url: base, timeoutMs: 500 })).error, "auth_failed")
  mode = "infoauth"
  assert.equal((await probeServer({ url: base, timeoutMs: 500 })).error, "auth_failed")
  mode = "v1"
  const v1 = await probeServer({ url: base, timeoutMs: 500 })
  assert.equal(v1.api, "v1")
  assert.equal(v1.version, "1.x")
  const unreachable = await probeServer({ url: "http://127.0.0.1:1", timeoutMs: 200 })
  assert.equal(unreachable.error, "unreachable")
})

test("connection URL and host validation cover blocked address variants", () => {
  assert.equal(isBlockedHost("127.0.0.1"), false)
  assert.equal(isBlockedHost("10.0.0.1"), false)
  assert.equal(isBlockedHost("169.254.169.254"), true)
  assert.equal(isBlockedHost("100.100.100.200"), true)
  assert.equal(isBlockedHost("fd00:ec2::254"), true)
  assert.equal(isBlockedHost("::ffff:169.254.169.254"), true)
  assert.equal(isBlockedHost("metadata.google.internal"), true)
  assert.equal(isBlockedHost("::1"), false)
  assert.equal(isBlockedHost(""), false)
  assert.equal(isBlockedHost("example.test"), false)
  assert.throws(() => normalizeServerUrl("http://user:secret@example.test"), (error) => error.code === "invalid_url" && /Put the password/.test(error.message))
  assert.throws(() => normalizeServerUrl("ftp://example.test"), (error) => error.code === "invalid_url")
  assert.equal(normalizeServerUrl("http://Example.test/path/#frag"), "http://example.test/path")
  assert.throws(() => normalizeServerUrl("http://169.254.169.254/latest"), (error) => error.code === "blocked_target")
  assert.equal(basicAuthHeader("", ""), "Basic " + Buffer.from("opencode:").toString("base64"))
})

test("probeServer reports malformed JSON, non-JSON and timeout outcomes", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end("not json")
    } else if (req.url === "/global/health") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("plain text health")
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const malformed = await probeServer({ url: "http://127.0.0.1:" + server.address().port, timeoutMs: 500 })
  assert.equal(malformed.error, "unreachable_or_not_opencode")
  const hang = http.createServer(() => {})
  await new Promise((resolve) => hang.listen(0, "127.0.0.1", resolve))
  t.after(() => { hang.closeAllConnections?.(); hang.close() })
  const timeout = await probeServer({ url: "http://127.0.0.1:" + hang.address().port, timeoutMs: 40 })
  assert.equal(timeout.error, "timeout")
})

test("backup listing skips broken entries and auth covers code/pair failures", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge2-auth-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  ensureDir(paths.backupsDir, 0o700)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  try {
    const backup = createBackup({ paths, appVersion: "1", settings: {}, connections: { rawForBackup: () => [] }, passphrase: "long-passphrase" })
    fs.symlinkSync("missing-target", path.join(paths.backupsDir, "broken.ocs.json"))
    assert.equal(listBackups(paths).length, 1)
    assert.equal(readBackup(paths, backup.name).data.appVersion, "1")
    assert.throws(() => readBackup(paths, "missing.ocs.json"), (error) => error.status === 404)
    assert.throws(() => readBackup(paths, ""), (error) => error.code === "invalid_name")
    const nullSettingsBackup = createBackup({ paths, appVersion: "1", settings: null, connections: { rawForBackup: () => [] }, passphrase: "long-passphrase" })
    assert.throws(
      () => restoreBackup({ paths, data: readBackup(paths, nullSettingsBackup.name).data, passphrase: "long-passphrase", apply() {} }),
      (error) => error.code === "invalid_backup",
    )
    writeJsonAtomic(paths.sessions, { sessions: null, devices: null })
    const auth = new AuthService(paths, logger)
    assert.equal(auth.listDevices().length, 0)
    assert.throws(() => auth.loginWithCode("short", { headers: {} }), (error) => error.code === "invalid_code")
    const loginCode = auth.issueLoginCode()
    assert.ok(auth.loginWithCode(loginCode, { headers: {} }).token)
    assert.throws(() => auth.loginWithCode(loginCode, { headers: {} }), (error) => error.code === "invalid_code")
    const expiredCode = auth.issueLoginCode({ ttlMs: -1000 })
    assert.throws(() => auth.loginWithCode(expiredCode, { headers: {} }), (error) => error.code === "invalid_code")
    const pairCode = auth.createPairingCode({ deviceHint: "Phone hint" })
    assert.throws(() => auth.loginWithCode(pairCode, { headers: {} }), (error) => error.code === "invalid_code")
    const paired = auth.pairDevice(pairCode, { headers: { "user-agent": "UA" } }, { name: "" })
    assert.equal(paired.device.name, "Phone hint")
    assert.throws(() => auth.pairDevice(pairCode, { headers: {} }), (error) => error.code === "invalid_code")
    const limiter = new RateLimiter({ windowMs: 20, max: 1 })
    limiter.hit("key")
    assert.equal(limiter.check("key").allowed, false)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(limiter.check("key").allowed, true)
    assert.equal(limiter.entries.size, 1)
    assert.equal(auth.authenticate({ headers: { authorization: "Bearer wrong-token" } }).ok, false)
    assert.equal(auth.authenticate({ headers: { authorization: "Bearer " } }).ok, false)
    const pairNoHint = auth.createPairingCode()
    const pairedDefault = auth.pairDevice(pairNoHint, { headers: {} }, {})
    assert.equal(pairedDefault.device.name, "Paired device")
    assert.equal(pairedDefault.device.userAgent, "")
    auth.devices.delete(pairedDefault.device.id)
    assert.equal(auth.authenticate({ headers: { cookie: "ocstudio_session=" + pairedDefault.token } }).ok, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("settings merge/update, logger defaults and backup read failures cover remaining branches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge2-more-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  ensureDir(paths.backupsDir, 0o700)
  try {
    const merged = mergeSettings(DEFAULT_SETTINGS, null)
    assert.equal(merged.engine.mode, DEFAULT_SETTINGS.engine.mode)
    const partial = mergeSettings(DEFAULT_SETTINGS, { ignored: undefined, engine: { port: 4321 } })
    assert.equal(partial.engine.port, 4321)
    assert.equal("ignored" in partial, false)
    const updated = updateSettings(paths, partial, { host: { port: 4322 } })
    assert.equal(updated.host.port, 4322)
    const target = { oldKey: 1 }
    applySettingsInPlace(target, { next: 2 })
    assert.deepEqual(target, { next: 2 })
    const defaultLogger = new Logger(paths)
    assert.equal(defaultLogger.quiet, false)
    defaultLogger.lines = Array.from({ length: 2002 }, (_, index) => "line-" + index)
    const originalOut = process.stdout.write
    let written = ""
    try {
      process.stdout.write = (chunk) => { written += String(chunk); return true }
      defaultLogger.info("written line")
    } finally {
      process.stdout.write = originalOut
    }
    assert.match(written, /written line/)
    assert.equal(defaultLogger.lines.length, 2000)
    const originalAppend = fs.appendFileSync
    try {
      fs.appendFileSync = () => { throw new Error("disk full") }
      defaultLogger.info("still recorded in memory")
    } finally {
      fs.appendFileSync = originalAppend
    }
    assert.match(defaultLogger.lines.at(-1), /still recorded in memory/)
    const secretLogger = new Logger(paths, { secrets: ["top-secret"] })
    secretLogger.info("visible top-secret", { toJSON() { throw new Error("meta failed") } })
    assert.match(secretLogger.recent().at(-1), /\[redacted\]/)
    const emptyLoggerPaths = createPaths(path.join(dir, "empty-log"))
    const emptyLogger = new Logger(emptyLoggerPaths)
    assert.deepEqual(emptyLogger.recent(5), [])
    const backup = createBackup({ paths, appVersion: "1", settings: {}, connections: { rawForBackup: () => [] }, passphrase: "long-passphrase" })
    const originalReaddir = fs.readdirSync
    const originalStat = fs.statSync
    const originalRead = fs.readFileSync
    try {
      fs.readdirSync = () => { throw new Error("readdir failed") }
      assert.deepEqual(listBackups(paths), [])
      fs.readdirSync = originalReaddir
      fs.statSync = () => { throw new Error("stat failed") }
      assert.deepEqual(listBackups(paths), [])
      fs.statSync = originalStat
      fs.readFileSync = () => { throw new Error("read failed") }
      assert.throws(() => readBackup(paths, backup.name), (error) => error.status === 404)
    } finally {
      fs.readdirSync = originalReaddir
      fs.statSync = originalStat
      fs.readFileSync = originalRead
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
