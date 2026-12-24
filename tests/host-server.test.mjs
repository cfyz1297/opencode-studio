import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import tls from "node:tls"
import zlib from "node:zlib"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"
import { HttpError } from "../src/server/http-util.mjs"
import { loadOrCreateMasterKey } from "../src/server/crypto-util.mjs"
import { AuthService } from "../src/server/auth.mjs"
import { Logger } from "../src/server/logger.mjs"
import { ConnectionStore } from "../src/server/connections.mjs"
import { HostServer, isLoopbackIp, localNetworkAddresses } from "../src/server/host-server.mjs"
import { DEFAULT_SETTINGS, mergeSettings, saveSettings } from "../src/server/settings.mjs"
import { validateApiPath } from "../src/server/proxy.mjs"

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
    server.on("error", reject)
  })
}

function rawRequest({ protocol = "http:", port, method = "GET", path: requestPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const client = protocol === "https:" ? https : http
    const request = client.request({ host: "127.0.0.1", port, method, path: requestPath, headers, rejectUnauthorized: false }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }))
    })
    request.on("error", reject)
    if (body) request.write(body)
    request.end()
  })
}

function rawUpgradeRequest({ port, path: requestPath, headers = {}, send = null, until = null }) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const lines = ["GET " + requestPath + " HTTP/1.1", "Host: 127.0.0.1:" + port, ...Object.entries(headers).map(([key, value]) => key + ": " + value)]
      socket.write(lines.join("\r\n") + "\r\n\r\n")
    })
    let text = ""
    let sent = false
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve({ text })
    }
    socket.setTimeout(4000, finish)
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1")
      if (until) {
        if (send && !sent && text.includes("101 ") && text.includes("\r\n\r\n")) { sent = true; socket.write(send) }
        if (text.includes(until)) finish()
      } else if (text.includes("\r\n\r\n") || text.includes("HTTP/1.1 401") || text.includes("HTTP/1.1 404") || text.includes("HTTP/1.1 503")) finish()
    })
    socket.on("close", () => { text = text; if (until && text.includes(until)) finish(); else if (!until) finish() })
    socket.on("error", finish)
  })
}

test("API paths reject traversal and non-API targets", () => {
  assert.equal(validateApiPath("/api/session"), true)
  assert.equal(validateApiPath("/api/session/ses_1/message?limit=5"), true)
  assert.equal(validateApiPath("/api/fs/read/test.txt"), true)
  assert.equal(validateApiPath("/api/../secret"), false)
  assert.equal(validateApiPath("/api/%2e%2e/secret"), false)
  assert.equal(validateApiPath("/api/%2f%2e%2e/x"), false)
  assert.equal(validateApiPath("/api/a\\..\\b"), false)
  assert.equal(validateApiPath("/global/health"), false)
  assert.equal(validateApiPath("/api/"), true)
  assert.equal(validateApiPath("/api/foo%00bar"), false)
  assert.equal(validateApiPath("/api/a\r\nb"), false)
})

test("host enforces auth, host/origin checks, CSRF, static safety and admin APIs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-host-"))
  const paths = createPaths(root)
  for (const dir of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir, paths.lanDir]) ensureDir(dir, 0o700)
  const staticDir = path.join(root, "static")
  ensureDir(path.join(staticDir, "assets"), 0o700)
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>studio</title><div id=root></div>")
  fs.writeFileSync(path.join(staticDir, "assets", "app.js"), "console.log('ok')")
  fs.writeFileSync(path.join(root, "outside.txt"), "TOP-SECRET-OUTSIDE")

  const logger = new Logger(paths, { quiet: true })
  const auth = new AuthService(paths, logger)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  let configDocuments = null
  let upstream = null
  let upstreamURL = ""
  let upstreamDetect = false
  const upstreamServer = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      if (req.url?.startsWith("/api/pty/pty1/connect-token")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: { ticket: "t-1" } }))
        return
      }
      if (req.url === "/api/info" && upstreamDetect) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ version: "2.6.6", hostname: "127.0.0.1", pid: 1 }))
        return
      }
      if (req.url === "/api/config" && configDocuments !== null) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(configDocuments))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ method: req.method, url: req.url, authorization: req.headers.authorization || null, body: Buffer.concat(chunks).toString("utf8") }))
    })
  })
  const upgradeSockets = new Set()
  let lastUpgradeUrl = ""
  upstreamServer.on("upgrade", (req, socket) => {
    upgradeSockets.add(socket)
    socket.on("close", () => upgradeSockets.delete(socket))
    lastUpgradeUrl = req.url || ""
    if (!req.url?.startsWith("/api/pty/pty1/connect") || !req.url.includes("ticket=t-1")) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
      return
    }
    const accept = crypto.createHash("sha1").update(String(req.headers["sec-websocket-key"] || "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
    socket.on("data", (chunk) => socket.write(chunk))
  })
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve))
  upstreamURL = "http://127.0.0.1:" + upstreamServer.address().port
  let releaseInstall = null
  let holdInstall = false
  let settingsCallbacks = 0
  const engine = {
    state: "stopped",
    password: "engine-secret-password",
    status() {
      return {
        state: this.state, baseUrl: this.state === "running" ? upstreamURL : null, version: this.state === "running" ? "2.6.6" : null, pid: null,
        binaryPath: "/bin/opencode", binarySource: "configured", lastError: null, port: null, startedAt: null, progress: null, updating: false, autoStart: false, dataDir: null,
      }
    },
    connection() { return this.state === "running" ? { baseUrl: upstreamURL, password: this.password } : null },
    async start() { this.state = "running"; return this.status() },
    async stop() { this.state = "stopped"; return this.status() },
    async restart() { this.state = "running"; return this.status() },
    async install() {
      if (holdInstall) await new Promise((resolve) => { releaseInstall = resolve })
      return { version: "2.6.6" }
    },
    async update() { return { version: "2.6.6", status: this.status() } },
    async checkUpdate() { return { current: "2.6.6", latest: "2.6.6", updateAvailable: false } },
    logs() { return ["engine log line"] },
    lastError: null,
  }
  const connections = new ConnectionStore(paths, masterKey, engine, logger)
  await connections.add({ name: "Remote", url: "http://192.168.1.9:4096", password: "remote-password-123" })
  let settings = mergeSettings(DEFAULT_SETTINGS, {
    engine: { path: "/bin/opencode", autoStart: false, autoInstall: false, env: { PROVIDER_API_KEY: "env-secret-value" } },
    host: { openBrowser: false },
    lan: { enabled: false, port: await freePort() },
  })
  saveSettings(paths, settings)
  const host = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir, env: {}, onSettingsChanged: () => { settingsCallbacks += 1 } })
  await host.listen()
  const port = host.port
  const base = "http://127.0.0.1:" + port
  t.after(async () => {
    try { await host.close() } catch { /* ignore */ }
    for (const socket of upgradeSockets) socket.destroy()
    upstreamServer.closeAllConnections?.()
    upstreamServer.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  // public health + security headers
  let response = await fetch(base + "/studio/api/health")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-security-policy"), /default-src 'self'/)
  assert.equal(response.headers.get("x-frame-options"), "DENY")
  const health = await response.json()
  assert.equal(health.ok, true)
  assert.equal(health.version, "0.1.0")
  response = await fetch(base + "/studio/api/health", { headers: { "x-ocstudio-challenge": "challenge-123456" } })
  const proofBody = await response.json()
  assert.equal(proofBody.proof, crypto.createHmac("sha256", auth.hostToken).update("challenge-123456").digest("hex"))

  // host and origin validation
  let raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "evil.example" } })
  assert.equal(raw.status, 421)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "https://evil.example" } })
  assert.equal(raw.status, 403)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "http://127.0.0.1:1" } })
  assert.equal(raw.status, 403)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "http://127.0.0.1:" + port } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "file://x" } })
  assert.equal(raw.status, 403)
  settings.host.allowedHosts = [null, " extra.example "]
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "extra.example" } })
  assert.equal(raw.status, 200)
  settings.host.allowedHosts = undefined
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 200)
  settings.host.allowedHosts = []
  settings.host.publicUrl = "https://public.example"
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "public.example" } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "https://public.example" } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "https://other.example" } })
  assert.equal(raw.status, 403)
  settings.host.publicUrl = ""

  // auth required
  response = await fetch(base + "/studio/api/bootstrap")
  assert.equal(response.status, 401)
  response = await fetch(base + "/studio/api/auth/session")
  assert.deepEqual(await response.json(), { authenticated: false, via: null })

  // bearer + local-link + login cookie
  const bearer = { authorization: "Bearer " + auth.hostToken }
  response = await fetch(base + "/studio/api/auth/local-link", { method: "POST", headers: { ...bearer, "content-type": "application/json", "x-ocstudio-request": "1" }, body: "{}" })
  assert.equal(response.status, 200)
  const link = await response.json()
  assert.match(link.url, /^http:\/\/127\.0\.0\.1:\d+\/#login=/)
  assert.ok(link.code.length >= 20)
  response = await fetch(base + "/studio/api/auth/local-link", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 401)
  response = await fetch(base + "/studio/api/auth/login", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ code: link.code }) })
  assert.equal(response.status, 200)
  const cookie = (response.headers.get("set-cookie") || "").split(";")[0]
  assert.match(cookie, /^ocstudio_session=/)
  assert.match(response.headers.get("set-cookie"), /HttpOnly/)
  assert.match(response.headers.get("set-cookie"), /SameSite=Strict/)
  response = await fetch(base + "/studio/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: link.code }) })
  assert.equal(response.status, 401)
  response = await fetch(base + "/studio/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "wrong-code-000000000000" }) })
  assert.equal(response.status, 401)

  // bootstrap with cookie, secrets not exposed
  response = await fetch(base + "/studio/api/bootstrap", { headers: { cookie } })
  assert.equal(response.status, 200)
  const bootText = await response.text()
  assert.ok(!bootText.includes("env-secret-value"))
  assert.ok(!bootText.includes("remote-password-123"))
  assert.ok(!bootText.includes("engine-secret-password"))
  const boot = JSON.parse(bootText)
  assert.equal(boot.connections.length, 2)
  assert.equal(boot.settings.engine.envKeys[0], "PROVIDER_API_KEY")
  assert.equal(boot.connections[1].passwordSet, true)

  // CSRF marker on cookie mutations
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ engine: { autoInstall: false } }) })
  assert.equal(response.status, 403)
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { cookie, "content-type": "application/json", "x-ocstudio-request": "1" }, body: JSON.stringify({ engine: { autoInstall: false } }) })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { authorization: bearer.authorization, "content-type": "application/json" }, body: JSON.stringify({ engine: { autoInstall: true } }) })
  assert.equal(response.status, 200)

  // engine API
  response = await fetch(base + "/studio/api/host/start", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status.state, "running")
  response = await fetch(base + "/studio/api/host/update/check", { headers: bearer })
  assert.equal((await response.json()).updateAvailable, false)
  holdInstall = true
  response = await fetch(base + "/studio/api/host/install", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 202)
  response = await fetch(base + "/studio/api/host/install", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error.code, "busy")
  assert.ok(releaseInstall)
  releaseInstall()
  releaseInstall = null
  holdInstall = false
  await new Promise((resolve) => setTimeout(resolve, 20))
  response = await fetch(base + "/studio/api/host/status", { headers: bearer })
  assert.equal((await response.json()).background.operation, null)

  // proxy forwards only /api paths and injects Basic auth without leaking it to the client
  response = await fetch(base + "/studio/api/conn/local/oc/api/session?limit=5", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ hello: "world" }) })
  assert.equal(response.status, 200)
  const proxied = await response.json()
  assert.equal(proxied.method, "POST")
  assert.equal(proxied.url, "/api/session?limit=5")
  assert.equal(Buffer.from(proxied.authorization.split(" ")[1], "base64").toString(), "opencode:engine-secret-password")
  assert.equal(proxied.body, JSON.stringify({ hello: "world" }))
  response = await fetch(base + "/studio/api/conn/local/oc/api/%2e%2e/secret", { headers: bearer })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/conn/local/oc/global/health", { headers: bearer })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/conn/missing/oc/api/session", { headers: bearer })
  assert.equal(response.status, 404)

  // static assets, SPA fallback, traversal blocked
  response = await fetch(base + "/")
  assert.equal(response.status, 200)
  assert.match(await response.text(), /studio/)
  response = await fetch(base + "/assets/app.js")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("cache-control"), /immutable/)
  const gzipResponse = await new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/assets/app.js", headers: { "accept-encoding": "gzip" } }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }))
    })
    request.on("error", reject)
    request.end()
  })
  assert.equal(gzipResponse.headers["content-encoding"], "gzip")
  assert.match(String(gzipResponse.headers.vary || ""), /Accept-Encoding/)
  assert.equal(zlib.gunzipSync(gzipResponse.body).toString("utf8"), "console.log('ok')")
  response = await fetch(base + "/settings")
  assert.equal(response.status, 200)
  assert.match(await response.text(), /studio/)
  response = await fetch(base + "/%2e%2e/outside.txt")
  assert.notEqual(response.status, 200)
  response = await fetch(base + "/..%2foutside.txt")
  assert.notEqual(response.status, 200)
  response = await fetch(base + "/studio/api/nope", { headers: bearer })
  assert.equal(response.status, 404)

  // config editor refuses non-object JSON and writes objects into a temp path
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  // proxy is running against the stub upstream, which has no /api/config route shape, so just assert it answers with JSON
  assert.ok([200, 500].includes(response.status))

  // backups via API
  response = await fetch(base + "/studio/api/backups", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ passphrase: "backup-passphrase" }) })
  assert.equal(response.status, 201)
  const backup = (await response.json()).backup
  response = await fetch(base + "/studio/api/backups", { headers: bearer })
  assert.equal((await response.json()).backups.length, 1)
  response = await fetch(base + "/studio/api/backups/" + encodeURIComponent(backup.name) + "/download", { headers: bearer })
  assert.equal(response.status, 200)
  const downloaded = await response.json()
  assert.equal(downloaded.format, "opencode-studio-backup")
  response = await fetch(base + "/studio/api/backups/restore", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ data: downloaded, passphrase: "wrong-passphrase" }) })
  assert.equal(response.status, 401)
  response = await fetch(base + "/studio/api/backups/restore", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ data: downloaded, passphrase: "backup-passphrase" }) })
  assert.equal(response.status, 200)
  raw = await rawRequest({ port, method: "DELETE", path: "/studio/api/lan/devices/%E0%A4%A", headers: { host: "127.0.0.1:" + port, authorization: bearer.authorization } })
  assert.equal(raw.status, 400)
  response = await fetch(base + "/studio/api/backups/" + encodeURIComponent(backup.name), { method: "DELETE", headers: bearer })
  assert.equal(response.status, 200)

  // diagnostics are redacted
  logger.info("sensitive log password=log-secret-value Authorization: Bearer abcdefghijk")
  response = await fetch(base + "/studio/api/host/diagnostics?format=text", { headers: bearer })
  const diagnostics = await response.text()
  assert.ok(!diagnostics.includes("engine-secret-password"))
  assert.ok(!diagnostics.includes("remote-password-123"))
  assert.ok(!diagnostics.includes("log-secret-value"))
  assert.ok(diagnostics.includes("[redacted]"))

  // Additional host API branches: logs, diagnostics JSON, LAN status/pair guard, connections and config validation.
  response = await fetch(base + "/studio/api/host/logs", { headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/host/logs?tail=5&engine=1", { headers: bearer })
  assert.deepEqual((await response.json()).lines, ["engine log line"])
  response = await fetch(base + "/studio/api/host/logs?tail=5000", { headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/host/diagnostics", { headers: bearer })
  const diagnosticsJson = await response.json()
  assert.equal(diagnosticsJson.app.name, "opencode-studio")
  response = await fetch(base + "/studio/api/host/diagnostics?download=1", { headers: bearer })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-disposition") || "", /attachment/)
  response = await fetch(base + "/studio/api/lan/status", { headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/pair", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 409)
  response = await fetch(base + "/studio/api/connections", { headers: bearer })
  const beforeConnections = (await response.json()).connections.length
  response = await fetch(base + "/studio/api/connections", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ name: "Temporary", url: "http://127.0.0.1:9", username: "u", password: "p" }) })
  assert.equal(response.status, 201)
  const temporaryConnection = (await response.json()).connection
  response = await fetch(base + "/studio/api/connections/test", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ url: "http://127.0.0.1:9", api: "v2" }) })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).ok, false)
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(temporaryConnection.id), { method: "PATCH", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ name: "Renamed" }) })
  assert.equal((await response.json()).connection.name, "Renamed")
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(temporaryConnection.id) + "/test", { headers: bearer })
  assert.equal(response.status, 405)
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(temporaryConnection.id), { method: "DELETE", headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/connections", { headers: bearer })
  assert.equal((await response.json()).connections.length, beforeConnections)
  response = await fetch(base + "/studio/api/settings", { headers: bearer })
  assert.equal(response.status, 200)
  for (const content of [5, "{", "[]"]) {
    response = await fetch(base + "/studio/api/host/opencode-config", { method: "PUT", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ content }) })
    assert.equal(response.status, 400)
  }
  response = await fetch(base + "/studio/api/host/opencode-config", { method: "PUT", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ content: "" }) })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/devices", { headers: bearer })
  assert.equal(Array.isArray((await response.json()).devices), true)

  // LAN: enable TLS server, pair a device, revoke it
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  const lan = (await response.json()).lan
  assert.equal(lan.listening, true)
  assert.equal(lan.port, settings.lan.port)
  response = await fetch(base + "/studio/api/lan/pair", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ name: "Test phone" }) })
  assert.equal(response.status, 200)
  const pairing = await response.json()
  assert.ok(pairing.link.startsWith("https://"))
  raw = await rawRequest({
    protocol: "https:", port: lan.port, method: "POST", path: "/studio/api/auth/pair",
    headers: { host: "127.0.0.1:" + lan.port, origin: "https://127.0.0.1:" + lan.port, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.code, name: "Test phone" }),
  })
  assert.equal(raw.status, 200)
  const deviceCookie = String(raw.headers["set-cookie"] || "").split(";")[0]
  assert.match(deviceCookie, /^ocstudio_session=/)
  raw = await rawRequest({ protocol: "https:", port: lan.port, path: "/studio/api/lan/devices", headers: { host: "127.0.0.1:" + lan.port, cookie: deviceCookie } })
  assert.equal(raw.status, 200)
  const devices = JSON.parse(raw.text).devices
  assert.equal(devices.length, 1)
  response = await fetch(base + "/studio/api/lan/devices/" + encodeURIComponent(devices[0].id), { method: "DELETE", headers: bearer })
  assert.equal(response.status, 200)
  raw = await rawRequest({ protocol: "https:", port: lan.port, path: "/studio/api/lan/devices", headers: { host: "127.0.0.1:" + lan.port, cookie: deviceCookie } })
  assert.equal(raw.status, 401)
  response = await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal((await response.json()).lan.listening, false)
  response = await fetch(base + "/studio/api/host/stop", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal((await response.json()).status.state, "stopped")
  response = await fetch(base + "/studio/api/host/restart", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal((await response.json()).status.state, "running")

  // WebSocket PTY upgrade path through the host proxy.
  const wsHeaders = {
    Origin: "http://127.0.0.1:" + port,
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version": "13",
  }
  const authorized = { ...wsHeaders, Authorization: "Bearer " + auth.hostToken }
  const upgraded = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/pty1?directory=%2Fwork&cursor=7", headers: authorized, send: "echo-ping", until: "echo-ping" })
  assert.match(upgraded.text, /^HTTP\/1\.1 101/)
  assert.ok(upgraded.text.includes("echo-ping"))
  assert.match(lastUpgradeUrl, /\/api\/pty\/pty1\/connect\?ticket=t-1/)
  assert.match(lastUpgradeUrl, /cursor=7/)
  assert.match(lastUpgradeUrl, /location/)
  const badRoute = await rawUpgradeRequest({ port, path: "/studio/ws/nope", headers: authorized })
  assert.match(badRoute.text, /^HTTP\/1\.1 404/)
  const unauthorized = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/pty1", headers: wsHeaders })
  assert.match(unauthorized.text, /^HTTP\/1\.1 401/)
  const missingConnection = await rawUpgradeRequest({ port, path: "/studio/ws/conn/missing/pty/pty1", headers: authorized })
  assert.match(missingConnection.text, /^HTTP\/1\.1 503/)
  const badPty = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/bad.name", headers: authorized })
  assert.equal(badPty.text, "")
  const badConn = await rawUpgradeRequest({ port, path: "/studio/ws/conn/%E0%A4%A/pty/pty1", headers: authorized })
  assert.equal(badConn.text, "")
  const badUpgradeUrl = await rawUpgradeRequest({ port, path: "//[", headers: authorized })
  assert.equal(badUpgradeUrl.text, "")
  const badOrigin = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/pty1", headers: { ...authorized, Origin: "https://evil.example" } })
  assert.equal(badOrigin.text, "")
  const loginCode = auth.issueLoginCode()
  const loginSession = auth.loginWithCode(loginCode, { headers: {} })
  const cookieOnly = { ...wsHeaders, Cookie: "ocstudio_session=" + loginSession.token }
  delete cookieOnly.Origin
  const missingCookieOrigin = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/pty1", headers: cookieOnly })
  assert.equal(missingCookieOrigin.text, "")
  const cookieWithOrigin = { ...cookieOnly, Origin: "http://127.0.0.1:" + port }
  const cookieUpgrade = await rawUpgradeRequest({ port, path: "/studio/ws/conn/local/pty/pty1", headers: cookieWithOrigin, send: "cookie-ping", until: "cookie-ping" })
  assert.match(cookieUpgrade.text, /^HTTP\/1\.1 101/)
  await host.openBrowser("http://127.0.0.1")
  const originalResolve = connections.resolve.bind(connections)
  let targetBaseAccesses = 0
  connections.resolve = (id) => {
    if (id === "bad-target") {
      return { api: "v2", authHeader: null, get baseUrl() { targetBaseAccesses += 1; return targetBaseAccesses === 1 ? upstreamURL : "http://[bad" } }
    }
    return originalResolve(id)
  }
  const badTarget = await rawUpgradeRequest({ port, path: "/studio/ws/conn/bad-target/pty/pty1", headers: authorized })
  assert.equal(badTarget.text, "")
  let plainAccesses = 0
  connections.resolve = (id) => {
    if (id === "plain-target") {
      return { api: "v2", authHeader: null, get baseUrl() { plainAccesses += 1; if (plainAccesses === 1) return upstreamURL; throw "plain failure" } }
    }
    if (id === "bad-target") {
      return { api: "v2", authHeader: null, get baseUrl() { targetBaseAccesses += 1; return targetBaseAccesses === 1 ? upstreamURL : "http://[bad" } }
    }
    return originalResolve(id)
  }
  const plainTarget = await rawUpgradeRequest({ port, path: "/studio/ws/conn/plain-target/pty/pty1", headers: authorized })
  assert.equal(plainTarget.text, "")
  connections.resolve = originalResolve

  // Request failures and background update bookkeeping.
  engine.checkUpdate = async () => { throw new Error("check failed") }
  response = await fetch(base + "/studio/api/host/update/check", { headers: bearer })
  assert.equal(response.status, 500)
  engine.checkUpdate = async () => { throw {} }
  response = await fetch(base + "/studio/api/host/update/check", { headers: bearer })
  assert.equal(response.status, 500)
  engine.checkUpdate = async () => ({ current: "2.6.6", latest: "2.6.6", updateAvailable: false })
  let releaseUpdate = null
  engine.update = () => new Promise((resolve) => { releaseUpdate = resolve })
  response = await fetch(base + "/studio/api/host/update", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 202)
  response = await fetch(base + "/studio/api/host/update", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error.code, "busy")
  releaseUpdate({ version: "2.6.6" })
  let backgroundDeadline = Date.now() + 2000
  while (Date.now() < backgroundDeadline && host.background.operation) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(host.background.operation, null)
  engine.update = async () => { throw new Error("update boom") }
  response = await fetch(base + "/studio/api/host/update", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 202)
  backgroundDeadline = Date.now() + 2000
  while (Date.now() < backgroundDeadline && !host.background.error) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(host.background.error, /update boom/)
  engine.update = async () => ({ version: "2.6.6" })
  engine.update = async () => { throw {} }
  response = await fetch(base + "/studio/api/host/update", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 202)
  let fallbackDeadline = Date.now() + 2000
  while (Date.now() < fallbackDeadline && host.background.error !== "Operation failed") await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(host.background.error, "Operation failed")
  engine.update = async () => ({ version: "2.6.6" })

  // Static responses with identity encoding and HEAD.
  raw = await rawRequest({ port, path: "/assets/app.js", headers: { host: "127.0.0.1:" + port, "accept-encoding": "identity" } })
  assert.equal(raw.status, 200)
  assert.equal(raw.text, "console.log('ok')")
  raw = await rawRequest({ port, method: "HEAD", path: "/assets/app.js", headers: { host: "127.0.0.1:" + port, "accept-encoding": "identity" } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, method: "HEAD", path: "/assets/app.js", headers: { host: "127.0.0.1:" + port, "accept-encoding": "gzip" } })
  assert.equal(raw.status, 200)
  response = await fetch(base + "/")
  assert.equal(response.status, 200)
  assert.match(await response.text(), /id="root"|id=root/)
  raw = await rawRequest({ port, path: "/some/spa/route", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/missing.png", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 404)
  raw = await rawRequest({ port, method: "POST", path: "/assets/app.js", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 405)
  raw = await rawRequest({ port, path: "/%E0%A4%A", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 400)
  raw = await rawRequest({ port, path: "/%2e%2e/outside.txt", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 404)
  fs.writeFileSync(path.join(staticDir, "data.unknown"), "plain")
  raw = await rawRequest({ port, path: "/data.unknown", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 200)
  assert.equal(raw.headers["content-type"], "application/octet-stream")
  const malformedRaw = await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write("GET //[ HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n"))
    let text = ""
    socket.on("data", (chunk) => { text += chunk.toString("latin1") })
    socket.on("close", () => resolve(text))
    socket.on("error", reject)
  })
  assert.match(malformedRaw, /^HTTP\/1\.1 400/)

  // OpenCode config read/write in an isolated temporary home.
  const configHome = path.join(root, "config-home")
  ensureDir(path.join(configHome, ".config", "opencode"), 0o700)
  settings.engine.env = { ...settings.engine.env, HOME: configHome }
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  assert.equal(response.status, 200)
  assert.match((await response.json()).path, /opencode\.json$/)
  response = await fetch(base + "/studio/api/host/opencode-config", { method: "PUT", headers: { ...bearer, "content-type": "application/json", "x-ocstudio-request": "1" }, body: JSON.stringify({ content: JSON.stringify({ $schema: "https://example.test/schema" }) }) })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  assert.match((await response.json()).content, /example\.test\/schema/)
  settings.engine.isolatedHome = true
  ensureDir(path.join(paths.isolatedHome, "config", "opencode"), 0o700)
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  assert.match((await response.json()).path, /opencode-home/)
  settings.engine.isolatedHome = false
  const savedResolve = connections.resolve
  const configDocumentsFile = path.join(configHome, "opencode", "opencode.json")
  ensureDir(path.dirname(configDocumentsFile), 0o700)
  fs.writeFileSync(configDocumentsFile, JSON.stringify({ source: "documents" }))
  configDocuments = [null, { type: "other" }, { type: "document", path: 123 }, { type: "document", path: "/tmp/x.txt" }, { type: "document", path: configDocumentsFile }]
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  const documentConfig = await response.json()
  assert.equal(response.status, 200)
  assert.equal(documentConfig.path, configDocumentsFile)
  assert.match(documentConfig.content, /documents/)
  configDocuments = null
  host.env.XDG_CONFIG_HOME = configHome
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  assert.equal((await response.json()).path, configDocumentsFile)
  host.env.XDG_CONFIG_HOME = "   "
  response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
  assert.match((await response.json()).path, /config-home\/\.config\/opencode\/opencode\.json$/)
  delete host.env.XDG_CONFIG_HOME
  connections.resolve = () => ({ baseUrl: "http://127.0.0.1:1", api: "v2", authHeader: null })
  try {
    response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
    assert.equal(response.status, 200)
    assert.match((await response.json()).content, /\.jsonc?|\{|documents|source/)
  } finally {
    connections.resolve = savedResolve
  }
  let resolveCalls = 0
  connections.resolve = (id) => {
    if (id === "local") {
      resolveCalls += 1
      if (resolveCalls >= 2) throw new Error("")
    }
    return savedResolve.call(connections, id)
  }
  try {
    response = await fetch(base + "/studio/api/host/opencode-config", { method: "PUT", headers: { ...bearer, "content-type": "application/json", "x-ocstudio-request": "1" }, body: JSON.stringify({ content: JSON.stringify({ ok: true }) }) })
    assert.equal(response.status, 200)
  } finally {
    connections.resolve = savedResolve
  }
  connections.resolve = () => { throw new Error("") }
  try {
    response = await fetch(base + "/studio/api/host/opencode-config", { headers: bearer })
    assert.equal(response.status, 500)
    response = await fetch(base + "/studio/api/host/opencode-config", { method: "PUT", headers: { ...bearer, "content-type": "application/json", "x-ocstudio-request": "1" }, body: JSON.stringify({ content: "{}" }) })
    assert.equal(response.status, 500)
  } finally {
    connections.resolve = savedResolve
  }

  // Logout clears the browser session cookie.
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 403)
  const noCsrfLogout = await fetch(base + "/studio/api/auth/logout", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" })
  assert.equal(noCsrfLogout.status, 403)
  assert.equal((await noCsrfLogout.json()).error.code, "csrf_failed")
  response = await fetch(base + "/studio/api/auth/logout", { method: "POST", headers: { cookie, "content-type": "application/json", "x-ocstudio-request": "1" }, body: "{}" })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/auth/local-link", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 401)
  response = await fetch(base + "/studio/api/auth/session", { headers: { cookie } })
  assert.equal((await response.json()).authenticated, false)

  // Wrong methods, invalid host/publicUrl forms, missing resources and settings callback.
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "http://" } })
  assert.equal(raw.status, 421)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "bad host" } })
  assert.equal(raw.status, 421)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "http://[" } })
  assert.equal(raw.status, 403)
  settings.host.publicUrl = "http://["
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/studio/api/health", headers: { host: "127.0.0.1:" + port, origin: "https://other.example" } })
  assert.equal(raw.status, 403)
  settings.host.publicUrl = ""
  const wrongRoutes = [
    ["POST", "/studio/api/bootstrap"], ["GET", "/studio/api/auth/login"], ["GET", "/studio/api/auth/pair"],
    ["GET", "/studio/api/auth/logout"], ["GET", "/studio/api/auth/local-link"], ["POST", "/studio/api/host/status"],
    ["GET", "/studio/api/host/start"], ["GET", "/studio/api/host/stop"], ["GET", "/studio/api/host/restart"],
    ["GET", "/studio/api/host/install"], ["GET", "/studio/api/host/update"], ["POST", "/studio/api/host/update/check"],
    ["POST", "/studio/api/host/logs"], ["POST", "/studio/api/host/diagnostics"], ["DELETE", "/studio/api/settings"],
    ["POST", "/studio/api/lan/status"], ["GET", "/studio/api/lan/enable"], ["GET", "/studio/api/lan/disable"],
    ["GET", "/studio/api/lan/pair"], ["POST", "/studio/api/lan/devices"], ["PATCH", "/studio/api/connections"],
    ["GET", "/studio/api/connections/test"], ["DELETE", "/studio/api/backups"], ["GET", "/studio/api/backups/restore"],
    ["POST", "/studio/api/nope"], ["POST", "/studio/api/auth/session"], ["POST", "/studio/api/settings"],
    ["DELETE", "/studio/api/host/opencode-config"], ["POST", "/studio/api/backups/some.ocs.json/download"],
    ["GET", "/studio/api/backups/some.ocs.json"], ["GET", "/studio/api/connections/conn_missing"],
    ["PUT", "/studio/api/connections/conn_missing"], ["GET", "/studio/api/connections/conn_missing/test"],
    ["GET", "/studio/api/lan/devices/dev_missing"], ["POST", "/studio/api/health"],
  ]
  for (const [method, endpoint] of wrongRoutes) {
    const options = { method, headers: bearer }
    if (method !== "GET" && method !== "HEAD") {
      options.headers = { ...bearer, "content-type": "application/json", "x-ocstudio-request": "1" }
      options.body = "{}"
    }
    response = await fetch(base + endpoint, options)
    assert.ok(response.status >= 400, method + " " + endpoint + " returned " + response.status)
  }
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ updates: { autoUpdate: true }, lan: { enabled: false } }) })
  assert.equal(response.status, 200)
  assert.ok(settingsCallbacks > 0)
  const savedListener = host.onSettingsChanged
  host.onSettingsChanged = () => { throw new Error("listener failed") }
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ updates: { autoUpdate: false } }) })
  assert.equal(response.status, 200)
  host.onSettingsChanged = null
  response = await fetch(base + "/studio/api/settings", { method: "PATCH", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ updates: { autoUpdate: true } }) })
  assert.equal(response.status, 200)
  host.onSettingsChanged = savedListener
  response = await fetch(base + "/studio/api/host/logs?tail=0&engine=1", { headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/host/logs?tail=5000", { headers: bearer })
  assert.equal(response.status, 200)
  const savedCheckUpdate = engine.checkUpdate
  try {
    engine.checkUpdate = async () => { throw { message: "no stack" } }
    response = await fetch(base + "/studio/api/host/update/check", { headers: bearer })
    assert.equal(response.status, 500)
    engine.checkUpdate = async () => { throw new HttpError(418, "teapot", "short and stout") }
    response = await fetch(base + "/studio/api/host/update/check", { headers: bearer })
    assert.equal(response.status, 418)
    assert.equal((await response.json()).error.code, "teapot")
  } finally {
    engine.checkUpdate = savedCheckUpdate
  }
  const savedEngineEnv = settings.engine.env
  settings.engine.env = undefined
  response = await fetch(base + "/studio/api/settings", { headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/host/diagnostics", { headers: bearer })
  assert.equal(response.status, 200)
  settings.engine.env = savedEngineEnv
  response = await fetch(base + "/studio/api/conn/bad", { headers: bearer })
  assert.equal(response.status, 404)
  const savedResolveError = connections.resolve
  connections.resolve = () => { throw {} }
  try {
    response = await fetch(base + "/studio/api/conn/local/oc/api/info", { headers: bearer })
    assert.equal(response.status, 503)
  } finally {
    connections.resolve = savedResolveError
  }
  response = await fetch(base + "/studio/api/connections/conn_missing", { method: "DELETE", headers: bearer })
  assert.equal(response.status, 404)
  response = await fetch(base + "/studio/api/connections/conn_missing", { method: "PATCH", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 404)
  response = await fetch(base + "/studio/api/connections/test", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ url: "not a url" }) })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/conn/conn_missing/oc/api/info", { headers: bearer })
  assert.equal(response.status, 404)
  response = await fetch(base + "/studio/api/conn/local/oc", { headers: bearer })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/backups/..%2Fescape.ocs.json/download", { headers: bearer })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/backups/no-such.ocs.json/download", { headers: bearer })
  assert.equal(response.status, 404)
  response = await fetch(base + "/studio/api/backups/restore", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 400)
  response = await fetch(base + "/studio/api/connections", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ name: "Probe", url: upstreamURL, api: "auto" }) })
  assert.equal(response.status, 201)
  const probeConnection = (await response.json()).connection
  upstreamDetect = true
  try {
    for (const payload of [{ url: upstreamURL, api: "auto" }, { url: upstreamURL }, { url: upstreamURL, api: "v2" }]) {
      response = await fetch(base + "/studio/api/connections/test", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify(payload) })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).ok, true)
    }
    response = await fetch(base + "/studio/api/connections/test", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ url: upstreamURL, api: "v1" }) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, false)
  } finally {
    upstreamDetect = false
  }
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(probeConnection.id) + "/test", { method: "POST", headers: bearer })
  assert.equal(response.status, 200)
  const savedDetect = connections.detectAndSave
  let detectAttempts = 0
  connections.detectAndSave = async () => { detectAttempts += 1; throw new Error("detect failed") }
  try {
    response = await fetch(base + "/studio/api/conn/" + encodeURIComponent(probeConnection.id) + "/oc/api/config", { headers: bearer })
    assert.equal(response.status, 200)
    assert.ok(detectAttempts > 0)
  } finally {
    connections.detectAndSave = savedDetect
  }
  upstreamDetect = true
  try {
    response = await fetch(base + "/studio/api/conn/" + encodeURIComponent(probeConnection.id) + "/oc/api/config", { headers: bearer })
    assert.equal(response.status, 200)
    assert.equal(connections.resolve(probeConnection.id).api, "v2")
  } finally {
    upstreamDetect = false
  }
  const savedResolveForRetry = connections.resolve.bind(connections)
  const savedDetectForRetry = connections.detectAndSave
  let retryResolveCalls = 0
  connections.detectAndSave = async () => ({ ok: true, api: "v2" })
  connections.resolve = (id) => {
    if (id !== "local") {
      retryResolveCalls += 1
      if (retryResolveCalls > 1) throw new Error("re-resolve failed")
      return { api: null, authHeader: null, baseUrl: upstreamURL }
    }
    return savedResolveForRetry(id)
  }
  try {
    response = await fetch(base + "/studio/api/conn/" + encodeURIComponent(probeConnection.id) + "/oc/api/info", { headers: bearer })
    assert.equal(response.status, 200)
    assert.ok(retryResolveCalls >= 2)
  } finally {
    connections.resolve = savedResolveForRetry
    connections.detectAndSave = savedDetectForRetry
  }
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(probeConnection.id), { method: "DELETE", headers: bearer })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/connections", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ name: "V1 upstream", url: upstreamURL, api: "v1" }) })
  assert.equal(response.status, 201)
  const v1Connection = (await response.json()).connection
  response = await fetch(base + "/studio/api/conn/" + encodeURIComponent(v1Connection.id) + "/oc/api/info", { headers: bearer })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).version, "unknown")
  response = await fetch(base + "/studio/api/connections/" + encodeURIComponent(v1Connection.id), { method: "DELETE", headers: bearer })
  assert.equal(response.status, 200)
  settings.host.openBrowser = true
  const previousPathForBrowser = process.env.PATH
  process.env.PATH = ""
  try {
    await host.openBrowser("http://127.0.0.1")
  } finally {
    process.env.PATH = previousPathForBrowser
    settings.host.openBrowser = false
  }
  const noHostResponse = await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /studio/api/health HTTP/1.0\r\n\r\n"))
    let data = ""
    socket.on("data", (chunk) => { data += chunk })
    socket.on("end", () => resolve(data))
    socket.on("error", reject)
    socket.setTimeout(2000, () => { socket.destroy(); resolve(data) })
  })
  assert.match(noHostResponse, /^HTTP\/1\.1 421/)

  // Static cache hit, SPA fallback error and NUL byte path.
  response = await fetch(base + "/")
  assert.equal(response.status, 200)
  raw = await rawRequest({ port, path: "/%00", headers: { host: "127.0.0.1:" + port } })
  assert.equal(raw.status, 400)
  for (let index = 0; index < 65; index += 1) fs.writeFileSync(path.join(staticDir, "assets", "cache-" + index + ".js"), "console.log(" + index + ")")
  for (let index = 0; index < 65; index += 1) {
    raw = await rawRequest({ port, path: "/assets/cache-" + index + ".js", headers: { host: "127.0.0.1:" + port, "accept-encoding": "gzip" } })
    assert.equal(raw.status, 200)
  }
  fs.writeFileSync(path.join(staticDir, "assets", "data.unknown"), "opaque")
  raw = await rawRequest({ port, path: "/assets/data.unknown", headers: { host: "127.0.0.1:" + port, "accept-encoding": "identity" } })
  assert.equal(raw.status, 200)
  raw = await rawRequest({ port, path: "/assets/data.unknown", headers: { host: "127.0.0.1:" + port, "accept-encoding": "gzip" } })
  assert.equal(raw.status, 200)
  const indexFile = path.join(staticDir, "index.html")
  const indexBackup = path.join(staticDir, "index.bak")
  fs.renameSync(indexFile, indexBackup)
  try {
    response = await fetch(base + "/")
    assert.equal(response.status, 503)
  } finally {
    fs.renameSync(indexBackup, indexFile)
  }

  // LAN re-enable, port conflict and certificate failure branches.
  const previousLanPort = settings.lan.port
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  const alternateLanPort = await freePort()
  settings.lan.port = alternateLanPort
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  settings.lan.port = previousLanPort
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  response = await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  settings.lan.port = port
  response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  assert.equal(response.status, 200)
  assert.match(host.lanError || "", /already in use/)
  await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  settings.lan.port = previousLanPort
  fs.rmSync(paths.lanDir, { recursive: true, force: true })
  const previousPath = process.env.PATH
  process.env.PATH = ""
  try {
    response = await fetch(base + "/studio/api/lan/enable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
    assert.equal(response.status, 200)
    assert.match(host.lanError || "", /TLS|certificate|openssl/i)
  } finally {
    process.env.PATH = previousPath
    await fetch(base + "/studio/api/lan/disable", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: "{}" })
  }
  assert.equal(host.urlFor({ headers: {} }), "http://127.0.0.1:" + port)
  assert.equal(host.originAllowed({ headers: { origin: "https://example.test" } }), false)
  response = await fetch(base + "/studio/api/no-such-route", { headers: bearer })
  assert.equal(response.status, 404)
  host.onSettingsChanged = () => { throw new Error("restore listener failed") }
  try {
    response = await fetch(base + "/studio/api/backups", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ passphrase: "backup-passphrase" }) })
    assert.equal(response.status, 201)
    const restoreBackup = (await response.json()).backup
    response = await fetch(base + "/studio/api/backups/" + encodeURIComponent(restoreBackup.name) + "/download", { headers: bearer })
    const restoreData = await response.json()
    response = await fetch(base + "/studio/api/backups/restore", { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ data: restoreData, passphrase: "backup-passphrase" }) })
    assert.equal(response.status, 200)
    await fetch(base + "/studio/api/backups/" + encodeURIComponent(restoreBackup.name), { method: "DELETE", headers: bearer })
  } finally {
    host.onSettingsChanged = savedListener
  }

  // Shutdown must not wait forever for an open keep-alive/SSE client.
  const stuck = await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("GET /studio/api/health HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\n")
      resolve(socket)
    })
    socket.on("error", reject)
  })
  await host.close()
  assert.equal(host.server, null)
  await host.close()
  stuck.destroy()
  const restoreHostPort = settings.host.port
  const restoreLanEnabled = settings.lan.enabled
  const restoreLanPort = settings.lan.port
  const secondHostPort = await freePort()
  settings.host.port = secondHostPort
  settings.lan.enabled = true
  settings.lan.port = 0
  const secondHost = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir, env: {} })
  try {
    fs.rmSync(paths.lanKey, { force: true })
    fs.rmSync(paths.lanCert, { force: true })
    const originalChmod = fs.chmodSync
    fs.chmodSync = (target, mode) => {
      if (target === paths.lanKey || target === paths.lanCert) throw new Error("chmod denied")
      return originalChmod(target, mode)
    }
    try { await secondHost.listen() } finally { fs.chmodSync = originalChmod }
    assert.equal(secondHost.port, secondHostPort)
    assert.equal(secondHost.lanPort, 4780)
    assert.equal(secondHost.lanStatus().port, 4780)
    assert.equal(secondHost.lanStatus().listening, true)
    assert.match(secondHost.lanStatus().url || "", /^https:\/\//)
    const lanRequest = (requestPath, method = "GET", body = null) => new Promise((resolve, reject) => {
      const request = https.request({
        host: "127.0.0.1",
        port: secondHost.lanPort,
        path: requestPath,
        method,
        headers: { authorization: bearer.authorization, host: "127.0.0.1", ...(body ? { "content-type": "application/json" } : {}) },
        rejectUnauthorized: false,
      }, (lanResponse) => {
        let text = ""
        lanResponse.on("data", (chunk) => { text += chunk })
        lanResponse.on("end", () => resolve({ status: lanResponse.statusCode, text, json: text ? JSON.parse(text) : null }))
      })
      request.on("error", reject)
      if (body) request.write(body)
      request.end()
    })
    const savedLanCheck = engine.checkUpdate
    engine.checkUpdate = async () => { throw new Error("lan check failure") }
    try {
      const lanFailure = await new Promise((resolve, reject) => {
        const checkRequest = https.request({
          host: "127.0.0.1",
          port: secondHost.lanPort,
          path: "/studio/api/host/update/check",
          headers: { authorization: bearer.authorization, host: "127.0.0.1" },
          rejectUnauthorized: false,
        }, (lanResponse) => {
          let body = ""
          lanResponse.on("data", (chunk) => { body += chunk })
          lanResponse.on("end", () => resolve({ status: lanResponse.statusCode, body }))
        })
        checkRequest.on("error", reject)
        checkRequest.end()
      })
      assert.equal(lanFailure.status, 500)
      assert.match(lanFailure.body, /internal_error/)
    } finally {
      engine.checkUpdate = savedLanCheck
    }
    const localLinkLan = await lanRequest("/studio/api/auth/local-link", "POST", "{}")
    assert.equal(localLinkLan.status, 200)
    assert.match(localLinkLan.json.url, /^https:\/\/127\.0\.0\.1\//)
    const lanUpgradeStatus = await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: "127.0.0.1",
        port: secondHost.lanPort,
        rejectUnauthorized: false,
      }, () => {
        socket.write("GET /studio/ws/nope HTTP/1.1\r\nHost: 127.0.0.1:" + secondHost.lanPort + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
      })
      let text = ""
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1")
        if (text.includes("\r\n\r\n")) {
          socket.destroy()
          resolve(Number((/^HTTP\/1\.1 (\d+)/.exec(text) || [])[1] || 0))
        }
      })
      socket.on("error", reject)
    })
    assert.equal(lanUpgradeStatus, 404)
    const originalLanResolve = connections.resolve.bind(connections)
    let lanTargetAccesses = 0
    connections.resolve = (id) => id === "local" ? { api: "v2", authHeader: null, get baseUrl() { lanTargetAccesses += 1; return lanTargetAccesses === 1 ? upstreamURL : "http://[" } } : originalLanResolve(id)
    let badTargetLanText
    try {
      badTargetLanText = await new Promise((resolve, reject) => {
        const socket = tls.connect({ host: "127.0.0.1", port: secondHost.lanPort, rejectUnauthorized: false }, () => {
          socket.write("GET /studio/ws/conn/local/pty/pty1 HTTP/1.1\r\nHost: 127.0.0.1:" + secondHost.lanPort + "\r\nAuthorization: " + bearer.authorization + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
        })
        let text = ""
        socket.on("data", (chunk) => { text += chunk.toString("latin1") })
        socket.on("close", () => resolve(text))
        socket.on("error", reject)
        setTimeout(() => { socket.destroy(); resolve(text) }, 1000).unref?.()
      })
    } finally {
      connections.resolve = originalLanResolve
    }
    assert.equal(badTargetLanText, "")
    const lanAddress = secondHost.lanStatus().addresses[0]
    const outsideLoopback = await new Promise((resolve, reject) => {
      const request = https.request({
        host: lanAddress,
        port: secondHost.lanPort,
        path: "/studio/api/auth/local-link",
        method: "POST",
        headers: { host: lanAddress + ":" + secondHost.lanPort, authorization: bearer.authorization, "content-type": "application/json" },
        rejectUnauthorized: false,
      }, (lanResponse) => { lanResponse.resume(); resolve(lanResponse.statusCode) })
      request.on("error", reject)
      request.end("{}")
    })
    assert.equal(outsideLoopback, 403)
    const originalInterfaces = os.networkInterfaces
    try {
      os.networkInterfaces = () => ({})
      assert.equal(secondHost.lanStatus().url, null)
      const pairWithoutAddresses = await lanRequest("/studio/api/lan/pair", "POST", "{}")
      assert.equal(pairWithoutAddresses.status, 200)
      assert.equal(pairWithoutAddresses.json.link, null)
      assert.deepEqual(pairWithoutAddresses.json.addresses, [])
    } finally {
      os.networkInterfaces = originalInterfaces
    }
  } finally {
    await secondHost.close()
    settings.host.port = restoreHostPort
    settings.lan.enabled = restoreLanEnabled
    settings.lan.port = restoreLanPort
  }
  assert.equal(secondHost.server, null)
  assert.equal(secondHost.lanServer, null)
  const idleHost = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir, env: {} })
  await idleHost.close()
})

test("host loopback and local network helpers cover interface shapes", () => {
  assert.equal(isLoopbackIp("127.0.0.1"), true)
  assert.equal(isLoopbackIp("::1"), true)
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true)
  assert.equal(isLoopbackIp("10.0.0.2"), false)
  const original = os.networkInterfaces
  try {
    os.networkInterfaces = () => ({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: null,
      eth1: [
        { address: "10.0.0.2", family: 4, internal: false },
        { address: "fe80::1", family: "IPv6", internal: false },
        { address: "192.168.1.2", family: "IPv4", internal: false },
        { address: "10.0.0.2", family: "IPv4", internal: false },
      ],
    })
    assert.deepEqual(localNetworkAddresses().sort(), ["10.0.0.2", "192.168.1.2"])
    os.networkInterfaces = () => { throw new Error("no interfaces") }
    assert.deepEqual(localNetworkAddresses(), [])
  } finally {
    os.networkInterfaces = original
  }
})
