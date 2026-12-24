import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPaths, resolveStudioHome } from "../src/server/app-paths.mjs"
import { openBrowserUrl } from "../src/server/browser.mjs"
import { AuthService, RateLimiter } from "../src/server/auth.mjs"
import { basicAuthHeader, ConnectionStore, isBlockedHost, normalizeServerUrl, probeServer } from "../src/server/connections.mjs"
import http from "node:http"
import { loadOrCreateMasterKey as loadMasterKey } from "../src/server/crypto-util.mjs"
import { decryptWithPassphrase, encryptWithPassphrase, loadOrCreateMasterKey, randomToken, safeEqual, sha256Hex } from "../src/server/crypto-util.mjs"
import { ensureDir, existsSync, fileSize, readJsonFile, removeIfExists, safeJoin, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { redactHeaders, redactText, redactUrl, redactValue } from "../src/shared/redact.mjs"
import { parseSseText, SseParser } from "../src/shared/sse.mjs"

test("app paths and browser launcher cover environment and safety branches", async (t) => {
  assert.equal(resolveStudioHome({ OPENCODE_STUDIO_HOME: "/tmp/studio-home" }), path.resolve("/tmp/studio-home"))
  assert.equal(resolveStudioHome({ XDG_DATA_HOME: "/tmp/xdg-data" }), path.join(path.resolve("/tmp/xdg-data"), "opencode-studio"))
  assert.equal(resolveStudioHome({}), path.join(os.homedir(), ".local", "share", "opencode-studio"))
  assert.equal(resolveStudioHome({ OPENCODE_STUDIO_HOME: "  ", XDG_DATA_HOME: " " }), path.join(os.homedir(), ".local", "share", "opencode-studio"))
  assert.equal(openBrowserUrl("javascript:alert(1)"), false)
  assert.equal(openBrowserUrl("not a url"), false)
  const previousPath = process.env.PATH
  process.env.PATH = ""
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  })
  assert.equal(openBrowserUrl("http://127.0.0.1:1234"), true)
  for (const platform of ["darwin", "win32"]) {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
    try {
      Object.defineProperty(process, "platform", { value: platform, configurable: true })
      assert.equal(openBrowserUrl("https://example.test/path"), true)
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor)
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 60))
})

test("auth cookies, pruning, limiter and malformed stored state branches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge-auth-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const writeLog = (target, value) => writeJsonAtomic(target, value, 0o600)
  const remove = (target) => fs.rmSync(target, { recursive: true, force: true })
  try {
    const token = "session-token-abc"
    const hash = sha256Hex(token)
    writeLog(paths.sessions, {
      sessions: [null, { hash: sha256Hex("expired"), expiresAt: Date.now() - 1 }, { hash, createdAt: 1, expiresAt: Date.now() + 60_000, deviceId: "dev_1", ip: "1.2.3.4", userAgent: "ua" }],
      devices: [null, { id: 2 }, { id: "dev_1", name: "Phone", createdAt: 1 }],
    })
    const auth = new AuthService(paths, logger)
    assert.equal(auth.listSessions().length, 1)
    assert.equal(auth.listDevices().length, 1)
    const req = { headers: { cookie: "ocstudio_session=" + token } }
    assert.equal(auth.authenticate(req).via, "cookie")
    assert.equal(new AuthService(paths, logger).hostToken, auth.hostToken)
    auth.sessions.set(sha256Hex("expired-login-token"), { hash: sha256Hex("expired-login-token"), expiresAt: Date.now() - 1 })
    assert.equal(auth.authenticate({ headers: { cookie: "ocstudio_session=expired-login-token" } }).ok, false)
    assert.equal(auth.authenticate({ headers: { authorization: "Bearer wrong" } }).ok, false)
    assert.equal(auth.authenticate({ headers: { authorization: "Bearer " + auth.hostToken } }).ok, true)
    assert.equal(auth.authenticate({ headers: {} }).ok, false)
    auth.revokeDevice("missing-device")
    auth.revokeDevice("dev_1")
    assert.equal(auth.authenticate(req).ok, false)
    assert.equal(auth.listDevices().length, 0)
    const code = auth.issueLoginCode()
    const session = auth.loginWithCode(code, { headers: {} })
    assert.equal(auth.authenticate({ headers: { cookie: "ocstudio_session=" + session.token } }).ok, true)
    auth.logout({ headers: { cookie: "ocstudio_session=" + session.token } })
    auth.logout({ headers: {} })
    assert.equal(auth.authenticate({ headers: { cookie: "ocstudio_session=" + session.token } }).ok, false)
    const out = {}
    const res = { setHeader(name, value) { out[name] = value } }
    auth.cookieFor(res, "cookie-token", true)
    assert.match(out["set-cookie"], /Secure/)
    auth.clearCookie(res, false)
    assert.match(out["set-cookie"], /Max-Age=0/)
    assert.doesNotMatch(out["set-cookie"], /Secure/)
    auth.sessions.set("old", { expiresAt: Date.now() - 1 })
    assert.equal(auth.listSessions().length, 0)
    auth.revokeAllSessions()
    const limiter = new RateLimiter({ windowMs: 1000, max: 2 })
    for (let i = 0; i < 500; i++) limiter.entries.set("old" + i, { start: Date.now() - 5000, count: 1 })
    limiter.hit("fresh")
    assert.equal(limiter.entries.size, 1)
    assert.equal(limiter.check("fresh").allowed, true)
    limiter.hit("fresh")
    limiter.hit("fresh")
    assert.equal(limiter.check("fresh").allowed, false)
  } finally {
    remove(dir)
  }
})

test("crypto, fsutil, redaction and SSE helpers cover defensive branches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge-utils-"))
  try {
    assert.equal(safeEqual("short", "longer"), false)
    assert.equal(safeEqual("same", "same"), true)
    assert.ok(randomToken(8).length >= 8)
    assert.equal(sha256Hex("x").length, 64)
    const masterKey = path.join(dir, "master.key")
    assert.equal(loadOrCreateMasterKey(masterKey).length, 32)
    fs.writeFileSync(masterKey, "broken")
    assert.equal(loadOrCreateMasterKey(masterKey).length, 32)
    assert.throws(() => decryptWithPassphrase("pw", null), /Unsupported/)
    const envelope = encryptWithPassphrase("pw", { value: 1 })
    assert.deepEqual(decryptWithPassphrase("pw", envelope), { value: 1 })
    assert.equal(readJsonFile(path.join(dir, "missing.json"), { fallback: true }).fallback, true)
    fs.writeFileSync(path.join(dir, "bad.json"), "{bad")
    assert.deepEqual(readJsonFile(path.join(dir, "bad.json"), { x: 1 }), { x: 1 })
    fs.writeFileSync(path.join(dir, "empty.json"), "  ")
    assert.equal(readJsonFile(path.join(dir, "empty.json"), null), null)
    writeJsonAtomic(path.join(dir, "ok.json"), { ok: 1 })
    assert.equal(readJsonFile(path.join(dir, "ok.json"), null).ok, 1)
    assert.equal(safeJoin(dir, "../outside"), null)
    assert.equal(safeJoin(dir, "ok/file"), path.join(path.resolve(dir), "ok/file"))
    assert.equal(safeJoin(dir, "."), path.resolve(dir))
    assert.equal(fileSize(path.join(dir, "missing.json")), 0)
    assert.ok(fileSize(path.join(dir, "ok.json")) > 0)
    assert.equal(existsSync(path.join(dir, "ok.json")), true)
    assert.equal(existsSync(path.join(dir, "missing.json")), false)
    removeIfExists(path.join(dir, "missing.json"))

    assert.equal(redactText(null), "")
    assert.equal(redactUrl("not a url"), "not a url")
    const cleanUrl = redactUrl("https://user:secret@example.test/x?token=abc&ok=1")
    assert.ok(!cleanUrl.includes("secret"))
    assert.match(cleanUrl, /token=(%5Bredacted%5D|\[redacted\])/)
    assert.equal(redactValue(10n), "10")
    assert.equal(redactValue(true, "apiKey"), "[redacted]")
    assert.equal(redactValue(3, "apiKey"), "[redacted]")
    let deep = 1
    for (let i = 0; i < 10; i++) deep = { n: deep }
    assert.ok(JSON.stringify(redactValue(deep)).includes("truncated"))
    assert.equal(redactValue({ password: undefined, token: "secret", ok: "x" }).token, "[redacted]")
    assert.equal(redactValue({ password: undefined }).password, undefined)
    assert.deepEqual(redactHeaders({ authorization: "Basic abc", cookie: "x", "x-api-key": "y", host: "h" }), { authorization: "[redacted]", cookie: "[redacted]", "x-api-key": "[redacted]", host: "h" })
    assert.deepEqual(redactHeaders(null), {})
    assert.match(redactText("password=secret", ["short", 42]), /password=\[redacted\]/)

    const events = []
    const parser = new SseParser((event) => events.push(event))
    parser.push(": hello\r\nevent: custom\r\ndata: hello\r\n\r\n")
    assert.equal(events[0].event, "custom")
    assert.equal(events[0].data, "hello")
    parser.push("id: 7\ndata: line1\ndata: line2\n\n")
    assert.equal(events[1].id, "7")
    assert.equal(events[1].data, "line1\nline2")
    parser.push("data: tail\n")
    parser.flush()
    parser.flush()
    assert.equal(events[2].raw, "tail")
    assert.equal(parseSseText("data: {\"a\":1}\n\n")[0].data.a, 1)
    assert.equal(parseSseText(":ping\n\n").length, 0)
    assert.equal(parseSseText("data\n\n")[0].raw, "")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("connections handle malformed URLs, blocked hosts and undecryptable files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge-connections-"))
  try {
    assert.throws(() => normalizeServerUrl("not a url"), (error) => error.code === "invalid_url")
    assert.equal(isBlockedHost("metadata.google.internal."), true)
    assert.equal(isBlockedHost("[::ffff:169.254.169.254]"), true)
    assert.equal(isBlockedHost("example.test"), false)
    assert.equal(isBlockedHost(""), false)
    assert.equal(basicAuthHeader("", ""), "Basic " + Buffer.from("opencode:").toString("base64"))
    const paths = createPaths(dir)
    ensureDir(paths.root, 0o700)
    ensureDir(paths.logsDir, 0o700)
    const masterKey = loadMasterKey(paths.masterKey)
    const warnings = []
    const logger = { info() {}, warn(message) { warnings.push(message) }, error() {}, debug() {} }
    fs.writeFileSync(paths.connections, JSON.stringify({ v: 1, iv: "AA==", tag: "BB==", data: "CC==" }))
    const engine = { status: () => ({ state: "stopped", baseUrl: null, version: null, pid: null, binaryPath: null, binarySource: null, lastError: null }), connection: () => null }
    const store = new ConnectionStore(paths, masterKey, engine, logger)
    assert.equal(store.list().length, 1)
    assert.equal(store.listPublic().length, 1)
    assert.ok(warnings.some((message) => message.includes("could not be decrypted")))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("probeServer and ConnectionStore detect v2/v1/auth/redirect and auto API branches", async (t) => {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://probe.local").pathname
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type })
      res.end(typeof body === "string" ? body : JSON.stringify(body))
    }
    if (pathname === "/v2/api/info") return send(200, { version: "2.6.7", pid: 1 })
    if (pathname === "/v2host/api/info") return send(200, { version: "2.6.7", urls: {}, hostname: "probe-host" })
    if (pathname === "/v1/api/info") return send(200, "<html>v1</html>", "text/html")
    if (pathname === "/v1/global/health") return send(200, { healthy: true, version: "1.2.3" })
    if (pathname === "/v1b/api/info") return send(200, {})
    if (pathname === "/v1b/global/health") return send(200, { healthy: true })
    if (pathname === "/v1c/api/info") return send(200, {})
    if (pathname === "/v1c/global/health") return send(200, { version: "" })
    if (pathname === "/auth/api/info" || pathname === "/auth/global/health") return send(401, { error: "denied" })
    if (pathname === "/authok/api/info") return send(401, { error: "denied" })
    if (pathname === "/authok/global/health") return send(200, { healthy: true, version: "1.0.0" })
    if (pathname === "/redir/api/info") return send(200, "<html>html</html>", "text/html")
    if (pathname === "/redir/global/health") { res.writeHead(302, { location: "/other" }); res.end("go"); return }
    if (pathname === "/junk/api/info") return send(200, { not: "opencode" })
    if (pathname === "/junk/global/health") return send(200, {})
    if (pathname === "/badjson/api/info") return send(200, "{bad")
    if (pathname === "/badjson/global/health") return send(500, {})
    if (pathname === "/v2/api/info" || pathname.endsWith("/api/info")) return send(500, {})
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })
  const base = "http://127.0.0.1:" + server.address().port
  const v2 = await probeServer({ url: base + "/v2" })
  assert.equal(v2.api, "v2")
  assert.equal(v2.version, "2.6.7")
  assert.equal(v2.hostname, null)
  const v2host = await probeServer({ url: base + "/v2host", password: "secret" })
  assert.equal(v2host.hostname, "probe-host")
  const v1 = await probeServer({ url: base + "/v1" })
  assert.equal(v1.api, "v1")
  assert.equal(v1.version, "1.2.3")
  assert.equal((await probeServer({ url: base + "/v1b" })).version, "1.x")
  assert.equal((await probeServer({ url: base + "/v1c" })).version, "1.x")
  assert.equal((await probeServer({ url: base + "/auth" })).error, "auth_failed")
  assert.equal((await probeServer({ url: base + "/authok" })).api, "v1")
  assert.equal((await probeServer({ url: base + "/redir" })).error, "redirected")
  assert.equal((await probeServer({ url: base + "/junk" })).error, "unreachable_or_not_opencode")
  assert.equal((await probeServer({ url: base + "/badjson" })).error, "unreachable_or_not_opencode")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }) }
  try {
    assert.equal((await probeServer({ url: "http://127.0.0.1:1" })).error, "timeout")
    globalThis.fetch = async () => { throw new Error("offline") }
    assert.equal((await probeServer({ url: "http://127.0.0.1:1" })).error, "unreachable")
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(normalizeServerUrl("HTTP://Example.TEST/base///#frag"), "http://example.test/base")
  assert.throws(() => normalizeServerUrl("http://user:pass@example.test"), (error) => error.code === "invalid_url")
  assert.throws(() => normalizeServerUrl("http://metadata.google.internal"), (error) => error.code === "blocked_target")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-edge-detect-"))
  try {
    const paths = createPaths(dir)
    ensureDir(paths.root, 0o700)
    ensureDir(paths.logsDir, 0o700)
    const masterKey = loadMasterKey(paths.masterKey)
    const engine = { status: () => ({ state: "stopped", baseUrl: null, version: null, pid: null, binaryPath: null, binarySource: null, lastError: null }), connection: () => null }
    const store = new ConnectionStore(paths, masterKey, engine, { info() {}, warn() {}, error() {}, debug() {} })
    const auto = await store.add({ name: "Auto", url: base + "/v2", api: "auto" })
    const detected = await store.detectAndSave(auto.id)
    assert.equal(detected.ok, true)
    assert.equal(detected.api, "v2")
    assert.equal(store.resolvedApi(auto.id), "v2")
    const mismatch = await store.test({ url: base + "/v2", api: "v1" })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.error, "api_mismatch")
    const forced = await store.add({ name: "Forced", url: base + "/v2", api: "v1" })
    assert.equal((await store.detectAndSave(forced.id)).ok, true)
    assert.equal(store.resolvedApi(forced.id), "v1")
    assert.equal((await store.test(forced.id)).ok, true)
    await assert.rejects(store.detectAndSave("conn_missing"), (error) => error.status === 404)
    await store.update(forced.id, { api: "auto" })
    assert.equal(store.resolvedApi(forced.id), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
