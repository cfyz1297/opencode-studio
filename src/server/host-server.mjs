import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import crypto from "node:crypto"
import zlib from "node:zlib"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { openBrowserUrl } from "./browser.mjs"
import { HttpError, readJson, requestIp, securityHeaders, sendError, sendJson, parseCookies } from "./http-util.mjs"
import { ensureDir, existsSync, safeJoin, readJsonFile, writeJsonAtomic, writeFileAtomic } from "./fsutil.mjs"
import { proxyHttp, proxyPtyUpgrade, requestJson, validateApiPath } from "./proxy.mjs"
import { handleV1Request } from "./v1-adapter.mjs"
import { probeServer, normalizeServerUrl } from "./connections.mjs"
import { buildDiagnostics, formatDiagnosticsText } from "./diagnostics.mjs"
import { createBackup, deleteBackup, listBackups, readBackup, restoreBackup } from "./backup.mjs"
import { CSRF_HEADER, SESSION_COOKIE } from "./auth.mjs"
import { mergeSettings, sanitizeSettingsPatch, saveSettings, applySettingsInPlace, DEFAULT_SETTINGS } from "./settings.mjs"
import { redactText } from "../shared/redact.mjs"
import { safeEqual } from "./crypto-util.mjs"

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
}

export function isLoopbackIp(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1"
}

function decodePathPart(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, "bad_request", "Malformed URL encoding")
  }
}

export function localNetworkAddresses() {
  const out = []
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.internal) continue
        if (item.family === "IPv4" || item.family === 4) out.push(item.address)
      }
    }
  } catch { /* ignore */ }
  return [...new Set(out)]
}

function hostnameOf(hostHeader) {
  try {
    const url = new URL("http://" + hostHeader)
    return url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  } catch {
    return ""
  }
}

function baseAllowedHosts() {
  const host = os.hostname().toLowerCase()
  return new Set(["localhost", "127.0.0.1", "::1", host, host + ".local"])
}

function certConfigFor(addresses) {
  const host = os.hostname()
  const dns = ["localhost", host, host + ".local"].filter(Boolean).map((name) => "DNS:" + name)
  const ips = ["127.0.0.1", "::1", ...addresses].map((ip) => "IP:" + ip)
  return {
    subject: "/CN=OpenCode Studio",
    extensions: ["basicConstraints=CA:FALSE", "keyUsage=digitalSignature,keyEncipherment", "extendedKeyUsage=serverAuth", "subjectAltName=" + [...new Set([...dns, ...ips])].join(",")],
  }
}

export class HostServer {
  constructor({ paths, settings, logger, auth, engine, connections, appInfo, staticDir, env = process.env, onSettingsChanged = null }) {
    this.paths = paths
    this.settings = settings
    this.onSettingsChanged = onSettingsChanged
    this.logger = logger
    this.auth = auth
    this.engine = engine
    this.connections = connections
    this.appInfo = appInfo
    this.staticDir = staticDir
    this.env = env
    this.server = null
    this.lanServer = null
    this.port = 0
    this.lanPort = 0
    this.lanError = null
    this.sockets = new Set()
    this.staticGzip = new Map()
    this.startedAt = Date.now()
    this.background = { operation: null, error: null, startedAt: null }
  }

  // ---------- lifecycle ----------

  async listen() {
    const host = "127.0.0.1"
    const port = Number(this.settings.host.port) > 0 ? Number(this.settings.host.port) : 0
    this.server = http.createServer((req, res) => {
      this.#handle(req, res).catch((error) => {
        this.logger.error("request failed: " + (error?.stack || error?.message || error))
        if (!res.headersSent) sendError(res, error instanceof HttpError ? error.status : 500, error.code || "internal_error", error instanceof HttpError ? error.message : "Internal server error")
        else res.destroy()
      })
    })
    this.server.on("connection", (socket) => {
      this.sockets.add(socket)
      socket.on("close", () => this.sockets.delete(socket))
    })
    this.server.on("upgrade", (req, socket, head) => {
      this.#handleUpgrade(req, socket, head).catch((error) => {
        this.logger.debug("upgrade failed: " + (error?.message || error))
        socket.destroy()
      })
    })
    await new Promise((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(port, host, () => { this.server.removeListener("error", reject); resolve() })
    })
    this.port = this.server.address().port
    if (this.settings.lan.enabled) await this.applyLan()
    return { url: "http://127.0.0.1:" + this.port }
  }

  async close() {
    // Upgraded WebSocket sockets are not covered by closeAllConnections(); destroy tracked sockets first.
    for (const socket of this.sockets) {
      try { socket.destroy() } catch { /* ignore */ }
    }
    this.sockets.clear()
    if (this.lanServer) {
      await this.#closeHttpServer(this.lanServer)
      this.lanServer = null
    }
    if (this.server) {
      await this.#closeHttpServer(this.server)
      this.server = null
    }
  }

  async #closeHttpServer(server) {
    await new Promise((resolve) => {
      server.close(() => resolve())
      // Open SSE/keep-alive connections would otherwise keep close() pending forever.
      server.closeAllConnections?.()
    })
  }

  urlFor(request) {
    const host = request?.headers?.host || ("127.0.0.1:" + this.port)
    const scheme = request?.socket?.encrypted ? "https" : "http"
    return scheme + "://" + host
  }

  // ---------- LAN / TLS ----------

  lanAddresses() {
    return localNetworkAddresses()
  }

  async ensureLanCertificate() {
    const addresses = this.lanAddresses()
    const metaFile = path.join(this.paths.lanDir, "cert-meta.json")
    const meta = readJsonFile(metaFile, null)
    const same = meta && Array.isArray(meta.addresses) && meta.addresses.join(",") === addresses.join(",") && existsSync(this.paths.lanCert) && existsSync(this.paths.lanKey)
    if (same) return
    ensureDir(this.paths.lanDir, 0o700)
    const config = certConfigFor(addresses)
    const configFile = path.join(this.paths.lanDir, "openssl.cnf")
    const lines = [
      "[req]",
      "distinguished_name=dn",
      "x509_extensions=v3",
      "prompt=no",
      "[dn]",
      "CN=OpenCode Studio",
      "[v3]",
      ...config.extensions,
      "",
    ]
    writeFileAtomic(configFile, lines.join("\n"), 0o600)
    const result = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", this.paths.lanKey, "-out", this.paths.lanCert,
      "-days", "365", "-config", configFile, "-extensions", "v3",
    ], { encoding: "utf8", timeout: 30_000 })
    if (result.error || result.status !== 0) {
      throw new HttpError(500, "tls_unavailable", "Could not generate a TLS certificate. Install openssl or disable LAN access.")
    }
    try { fs.chmodSync(this.paths.lanKey, 0o600); fs.chmodSync(this.paths.lanCert, 0o644) } catch { /* ignore */ }
    writeJsonAtomic(metaFile, { addresses, createdAt: Date.now() }, 0o600)
  }

  async applyLan() {
    if (!this.settings.lan.enabled) {
      if (this.lanServer) {
        const server = this.lanServer
        this.lanServer = null
        this.lanPort = 0
        await this.#closeHttpServer(server)
      }
      return
    }
    if (this.lanServer) {
      if (Number(this.settings.lan.port) === this.lanPort) return
      const server = this.lanServer
      this.lanServer = null
      this.lanPort = 0
      await this.#closeHttpServer(server)
    }
    try {
      await this.ensureLanCertificate()
    } catch (error) {
      this.lanError = error?.message || "TLS setup failed"
      this.logger.error("LAN: " + this.lanError)
      return
    }
    const options = {
      key: fs.readFileSync(this.paths.lanKey),
      cert: fs.readFileSync(this.paths.lanCert),
      minVersion: "TLSv1.2",
    }
    const port = Number(this.settings.lan.port) || 4780
    const server = https.createServer(options, (req, res) => {
      this.#handle(req, res).catch((error) => {
        if (!res.headersSent) sendError(res, 500, "internal_error", "Internal server error")
        else res.destroy()
      })
    })
    server.on("connection", (socket) => {
      this.sockets.add(socket)
      socket.on("close", () => this.sockets.delete(socket))
    })
    server.on("upgrade", (req, socket, head) => {
      this.#handleUpgrade(req, socket, head).catch(() => socket.destroy())
    })
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(port, "0.0.0.0", () => { server.removeListener("error", reject); resolve() })
      })
      this.lanServer = server
      this.lanPort = port
      this.lanError = null
      this.logger.info("LAN access enabled on https://0.0.0.0:" + port)
    } catch (error) {
      this.lanError = error?.code === "EADDRINUSE" ? "Port " + port + " is already in use" : (error?.message || "LAN listen failed")
      this.logger.error("LAN listen failed: " + this.lanError)
      try { server.close() } catch { /* ignore */ }
    }
  }

  async disableLan() {
    this.settings.lan.enabled = false
    saveSettings(this.paths, this.settings)
    await this.applyLan()
    this.lanError = null
  }

  async enableLan() {
    this.settings.lan.enabled = true
    saveSettings(this.paths, this.settings)
    await this.applyLan()
  }

  lanStatus() {
    const addresses = this.lanAddresses()
    const port = Number(this.settings.lan.port) || 4780
    return {
      enabled: Boolean(this.settings.lan.enabled),
      listening: Boolean(this.lanServer),
      port,
      addresses,
      url: addresses.length ? "https://" + addresses[0] + ":" + port : null,
      tls: true,
      error: this.lanError,
    }
  }

  // ---------- request handling ----------

  hostAllowed(request) {
    const hostHeader = request.headers.host
    if (!hostHeader) return false
    const hostname = hostnameOf(hostHeader)
    if (!hostname) return false
    const allowed = baseAllowedHosts()
    if (this.settings.lan.enabled) for (const address of this.lanAddresses()) allowed.add(address.toLowerCase())
    if (this.settings.host.publicUrl) {
      try { allowed.add(new URL(this.settings.host.publicUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase()) } catch { /* ignore */ }
    }
    for (const extra of this.settings.host.allowedHosts || []) {
      if (typeof extra === "string" && extra.trim()) allowed.add(extra.trim().toLowerCase())
    }
    return allowed.has(hostname)
  }

  originAllowed(request) {
    const origin = request.headers.origin
    if (!origin) return true
    try {
      const url = new URL(origin)
      if (url.protocol !== "http:" && url.protocol !== "https:") return false
      // Same-origin requests must match the Host header including the port; reverse proxies can opt in with publicUrl.
      const requestHost = String(request.headers.host || "").toLowerCase()
      if (requestHost && url.host.toLowerCase() === requestHost) return this.hostAllowed(request)
      if (this.settings.host.publicUrl) {
        try {
          const publicOrigin = new URL(this.settings.host.publicUrl)
          if ((publicOrigin.protocol === "http:" || publicOrigin.protocol === "https:") && publicOrigin.origin === url.origin) return true
        } catch { /* ignore invalid publicUrl */ }
      }
      return false
    } catch {
      return false
    }
  }

  #applySecurityHeaders(res) {
    const headers = securityHeaders()
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  }

  settingsForClient() {
    const settings = JSON.parse(JSON.stringify(this.settings))
    const envKeys = Object.keys(settings.engine.env || {})
    settings.engine.env = undefined
    settings.engine.envKeys = envKeys
    return settings
  }

  async #handle(req, res) {
    this.#applySecurityHeaders(res)
    if (!this.hostAllowed(req)) {
      sendError(res, 421, "host_not_allowed", "Host is not allowed. Open the app through the address printed by the host.")
      return
    }
    if (!this.originAllowed(req)) {
      sendError(res, 403, "origin_not_allowed", "Origin is not allowed")
      return
    }
    const method = req.method
    let url
    try { url = new URL(req.url, "http://localhost") } catch { sendError(res, 400, "bad_request", "Malformed URL"); return }
    const pathname = url.pathname

    if (pathname === "/studio/api/health" && method === "GET") {
      const payload = { ok: true, app: this.appInfo.name, version: this.appInfo.version, time: Date.now() }
      const challenge = req.headers["x-ocstudio-challenge"]
      // Android and CLI callers can verify they reached the real host before sending the host token.
      if (typeof challenge === "string" && challenge.length >= 8 && challenge.length <= 256 && isLoopbackIp(requestIp(req))) {
        payload.proof = crypto.createHmac("sha256", this.auth.hostToken).update(challenge).digest("hex")
      }
      sendJson(res, 200, payload)
      return
    }
    if (pathname === "/studio/api/auth/session" && method === "GET") {
      const result = this.auth.authenticate(req)
      sendJson(res, 200, { authenticated: result.ok, via: result.via || null })
      return
    }
    if (pathname === "/studio/api/auth/login" && method === "POST") {
      const body = await readJson(req, 16 * 1024)
      const result = this.auth.loginWithCode(body.code, req)
      this.auth.cookieFor(res, result.token, Boolean(req.socket.encrypted))
      sendJson(res, 200, { ok: true, via: "cookie" })
      return
    }
    if (pathname === "/studio/api/auth/pair" && method === "POST") {
      const body = await readJson(req, 16 * 1024)
      const result = this.auth.pairDevice(body.code, req, { name: body.name })
      this.auth.cookieFor(res, result.token, Boolean(req.socket.encrypted))
      this.logger.info("paired device " + result.device.name + " from " + requestIp(req))
      sendJson(res, 200, { ok: true, device: { id: result.device.id, name: result.device.name } })
      return
    }
    if (pathname === "/studio/api/auth/logout" && method === "POST") {
      const auth = this.auth.authenticate(req)
      if (auth.via === "cookie" && req.headers[CSRF_HEADER] !== "1") { sendError(res, 403, "csrf_failed", "Missing request marker"); return }
      this.auth.logout(req)
      this.auth.clearCookie(res, Boolean(req.socket.encrypted))
      sendJson(res, 200, { ok: true })
      return
    }
    if (pathname === "/studio/api/auth/local-link" && method === "POST") {
      if (!isLoopbackIp(requestIp(req))) { sendError(res, 403, "loopback_only", "Local link generation is only available on loopback"); return }
      const header = req.headers.authorization
      const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : ""
      if (!token || !safeEqual(token, this.auth.hostToken)) { sendError(res, 401, "unauthorized", "Host token required"); return }
      const code = this.auth.issueLoginCode({ kind: "login" })
      const urlBase = this.urlFor(req)
      sendJson(res, 200, { code, url: urlBase + "/#login=" + encodeURIComponent(code), expiresInMs: this.auth.codeTtlMs })
      return
    }

    // Static UI files are public; the client shows the login screen itself.
    if (!pathname.startsWith("/studio/api/")) {
      await this.#serveStatic(req, res, pathname)
      return
    }

    // Everything below needs authentication.
    const auth = this.auth.authenticate(req)
    if (!auth.ok) {
      sendError(res, 401, "unauthorized", "Authentication required")
      return
    }
    if (method !== "GET" && method !== "HEAD" && auth.via === "cookie" && req.headers[CSRF_HEADER] !== "1") {
      sendError(res, 403, "csrf_failed", "Missing request marker")
      return
    }

    if (pathname.startsWith("/studio/api/conn/")) {
      const match = /^\/studio\/api\/conn\/([^/]+)\/oc(\/.*)?$/.exec(pathname)
      if (!match) { sendError(res, 404, "not_found", "Unknown route"); return }
      const connId = decodePathPart(match[1])
      const suffix = (match[2] || "") + url.search
      if (!validateApiPath(suffix)) { sendError(res, 400, "invalid_path", "Invalid OpenCode API path"); return }
      let target
      try { target = this.connections.resolve(connId) } catch (error) { sendError(res, error.status || 503, error.code || "engine_not_running", error.message); return }
      // Auto connections are classified lazily on their first API call. V1 servers get a compatibility adapter.
      let api = target.api
      if (!api && connId !== "local") {
        try {
          const detected = await this.connections.detectAndSave(connId)
          if (detected.ok && detected.api) api = detected.api
        } catch { /* fall through to the V2 proxy */ }
        if (api) { try { target = this.connections.resolve(connId) } catch { /* keep the first target */ } }
      }
      if (api === "v1") {
        try { await handleV1Request(req, res, target, suffix, this.logger) } catch (error) {
          if (!res.headersSent) sendError(res, 502, "upstream_error", redactText(error?.message || "OpenCode V1 request failed"))
          else { try { res.end() } catch { /* ignore */ } }
        }
        return
      }
      // Local engine and remote V2 endpoints pass through with the stored credentials.
      proxyHttp(req, res, target, suffix, this.logger)
      return
    }

    if (pathname === "/studio/api/bootstrap" && method === "GET") {
      sendJson(res, 200, {
        app: { name: this.appInfo.name, version: this.appInfo.version, startedAt: this.startedAt },
        auth: { via: auth.via },
        engine: this.engine.status(),
        connections: this.connections.list(),
        settings: this.settingsForClient(),
        lan: this.lanStatus(),
        backup: { count: listBackups(this.paths).length },
        background: this.background,
      })
      return
    }
    if (pathname === "/studio/api/host/status" && method === "GET") {
      sendJson(res, 200, { ...this.engine.status(), background: this.background })
      return
    }
    if (pathname === "/studio/api/host/start" && method === "POST") {
      const status = await this.engine.start()
      sendJson(res, 200, { ok: true, status })
      return
    }
    if (pathname === "/studio/api/host/stop" && method === "POST") {
      const status = await this.engine.stop()
      sendJson(res, 200, { ok: true, status })
      return
    }
    if (pathname === "/studio/api/host/restart" && method === "POST") {
      const status = await this.engine.restart()
      sendJson(res, 200, { ok: true, status })
      return
    }
    if (pathname === "/studio/api/host/install" && method === "POST") {
      if (!this.#runBackground("install", () => this.engine.install())) {
        sendError(res, 409, "busy", "Another background operation is already running")
        return
      }
      sendJson(res, 202, { accepted: true })
      return
    }
    if (pathname === "/studio/api/host/update" && method === "POST") {
      if (!this.#runBackground("update", () => this.engine.update())) {
        sendError(res, 409, "busy", "Another background operation is already running")
        return
      }
      sendJson(res, 202, { accepted: true })
      return
    }
    if (pathname === "/studio/api/host/update/check" && method === "GET") {
      const result = await this.engine.checkUpdate()
      sendJson(res, 200, result)
      return
    }
    if (pathname === "/studio/api/host/logs" && method === "GET") {
      const tail = Math.max(1, Math.min(1000, Number(url.searchParams.get("tail") || 200)))
      const lines = url.searchParams.get("engine") === "1" ? this.engine.logs(tail) : this.logger.recent(tail)
      sendJson(res, 200, { lines })
      return
    }
    if (pathname === "/studio/api/host/diagnostics" && method === "GET") {
      const report = buildDiagnostics({
        appInfo: this.appInfo,
        paths: this.paths,
        settings: this.settings,
        engine: this.engine,
        connections: this.connections,
        auth: this.auth,
        lan: this.lanStatus(),
        logger: this.logger,
        extraSecrets: [this.auth.hostToken],
      })
      if (url.searchParams.get("format") === "text" || url.searchParams.get("download") === "1") {
        const text = formatDiagnosticsText(report)
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'attachment; filename="opencode-studio-diagnostics.txt"',
          "cache-control": "no-store",
        })
        res.end(text)
      } else {
        sendJson(res, 200, report)
      }
      return
    }
    if (pathname === "/studio/api/host/opencode-config" && method === "GET") {
      try {
        const { file, content } = await this.#readOpencodeConfig()
        sendJson(res, 200, { path: file, content })
      } catch (error) {
        sendError(res, error.status || 500, error.code || "config_failed", error.message || "Could not read OpenCode config")
      }
      return
    }
    if (pathname === "/studio/api/host/opencode-config" && method === "PUT") {
      try {
        const body = await readJson(req, 2 * 1024 * 1024)
        if (typeof body.content !== "string") throw new HttpError(400, "invalid_config", "content must be a string")
        let parsed
        try { parsed = JSON.parse(body.content || "{}") } catch { throw new HttpError(400, "invalid_config", "Config must be valid JSON") }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "invalid_config", "Config must be a JSON object")
        const { file } = await this.#readOpencodeConfig()
        writeFileAtomic(file, JSON.stringify(parsed, null, 2) + "\n", 0o600)
        // Ask the running engine to reload its configuration; failure here is reported but the file is already saved.
        try {
          const target = this.connections.resolve("local")
          await requestJson(target, "POST", "/api/location/reload", { body: {} })
        } catch (error) {
          this.logger.warn("OpenCode config saved but reload failed: " + (error?.message || error))
        }
        sendJson(res, 200, { ok: true, path: file })
      } catch (error) {
        sendError(res, error.status || 500, error.code || "config_failed", error.message || "Could not save OpenCode config")
      }
      return
    }
    if (pathname === "/studio/api/settings" && method === "GET") {
      sendJson(res, 200, { settings: this.settingsForClient(), lan: this.lanStatus() })
      return
    }
    if (pathname === "/studio/api/settings" && method === "PATCH") {
      const body = await readJson(req, 128 * 1024)
      const patch = sanitizeSettingsPatch(body)
      // Mutate in place: EngineManager and other services hold a reference to this object.
      applySettingsInPlace(this.settings, mergeSettings(this.settings, patch))
      saveSettings(this.paths, this.settings)
      if ("lan" in patch) await this.applyLan()
      if (patch.updates) { try { this.onSettingsChanged?.(patch) } catch { /* listeners are optional */ } }
      sendJson(res, 200, { settings: this.settingsForClient(), lan: this.lanStatus(), restartRequired: Boolean(patch.engine?.port !== undefined || patch.engine?.hostname !== undefined || patch.engine?.path !== undefined || patch.engine?.isolatedHome !== undefined) })
      return
    }

    // LAN endpoints
    if (pathname === "/studio/api/lan/status" && method === "GET") {
      sendJson(res, 200, this.lanStatus())
      return
    }
    if (pathname === "/studio/api/lan/enable" && method === "POST") {
      await this.enableLan()
      sendJson(res, 200, { ok: true, lan: this.lanStatus() })
      return
    }
    if (pathname === "/studio/api/lan/disable" && method === "POST") {
      await this.disableLan()
      sendJson(res, 200, { ok: true, lan: this.lanStatus() })
      return
    }
    if (pathname === "/studio/api/lan/pair" && method === "POST") {
      if (!this.lanStatus().listening) { sendError(res, 409, "lan_disabled", "Enable LAN access first"); return }
      const body = await readJson(req, 16 * 1024)
      const code = this.auth.createPairingCode({ deviceHint: body.name })
      const status = this.lanStatus()
      const links = status.addresses.map((address) => "https://" + address + ":" + status.port + "/#pair=" + encodeURIComponent(code))
      sendJson(res, 200, { code, links, link: links[0] || null, addresses: status.addresses, port: status.port, expiresInMs: this.auth.codeTtlMs })
      return
    }
    if (pathname === "/studio/api/lan/devices" && method === "GET") {
      sendJson(res, 200, { devices: this.auth.listDevices() })
      return
    }
    const deviceMatch = /^\/studio\/api\/lan\/devices\/([^/]+)$/.exec(pathname)
    if (deviceMatch && method === "DELETE") {
      this.auth.revokeDevice(decodePathPart(deviceMatch[1]))
      sendJson(res, 200, { ok: true, devices: this.auth.listDevices() })
      return
    }

    // Connections
    if (pathname === "/studio/api/connections" && method === "GET") {
      sendJson(res, 200, { connections: this.connections.list() })
      return
    }
    if (pathname === "/studio/api/connections" && method === "POST") {
      const body = await readJson(req, 64 * 1024)
      const connection = await this.connections.add(body)
      sendJson(res, 201, { connection })
      return
    }
    if (pathname === "/studio/api/connections/test" && method === "POST") {
      const body = await readJson(req, 64 * 1024)
      const result = await probeServer({ url: body.url, username: body.username, password: body.password })
      sendJson(res, 200, { ok: !result.error && (body.api === "auto" || !body.api || body.api === result.api), ...result })
      return
    }
    const connMatch = /^\/studio\/api\/connections\/([^/]+)(\/test)?$/.exec(pathname)
    if (connMatch) {
      const id = decodePathPart(connMatch[1])
      if (connMatch[2]) {
        if (method !== "POST") { sendError(res, 405, "method_not_allowed", "Method not allowed"); return }
        const result = await this.connections.detectAndSave(id)
        sendJson(res, 200, result)
        return
      }
      if (method === "PATCH" || method === "PUT") {
        const body = await readJson(req, 64 * 1024)
        const connection = await this.connections.update(id, body)
        sendJson(res, 200, { connection })
        return
      }
      if (method === "DELETE") {
        this.connections.remove(id)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    // Backups
    if (pathname === "/studio/api/backups" && method === "GET") {
      sendJson(res, 200, { backups: listBackups(this.paths) })
      return
    }
    if (pathname === "/studio/api/backups" && method === "POST") {
      const body = await readJson(req, 16 * 1024)
      const backup = createBackup({
        paths: this.paths,
        appVersion: this.appInfo.version,
        settings: this.settings,
        connections: this.connections,
        passphrase: body.passphrase,
      })
      sendJson(res, 201, { backup })
      return
    }
    if (pathname === "/studio/api/backups/restore" && method === "POST") {
      const body = await readJson(req, 32 * 1024 * 1024)
      const result = restoreBackup({
        paths: this.paths,
        data: body.data,
        passphrase: body.passphrase,
        apply: (payload) => {
          const restored = mergeSettings(DEFAULT_SETTINGS, payload.settings)
          applySettingsInPlace(this.settings, sanitizeRestoredSettings(restored))
          saveSettings(this.paths, this.settings)
          if (Array.isArray(payload.connections)) this.connections.replaceFromBackup(payload.connections)
        },
      })
      try { this.onSettingsChanged?.({ restored: true }) } catch { /* listeners are optional */ }
      await this.applyLan()
      sendJson(res, 200, { ok: true, ...result })
      return
    }
    const backupMatch = /^\/studio\/api\/backups\/([^/]+)(\/download)?$/.exec(pathname)
    if (backupMatch) {
      const name = decodePathPart(backupMatch[1])
      if (backupMatch[2]) {
        if (method !== "GET") { sendError(res, 405, "method_not_allowed", "Method not allowed"); return }
        const { file, data } = readBackup(this.paths, name)
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="' + path.basename(file) + '"',
          "cache-control": "no-store",
        })
        res.end(JSON.stringify(data, null, 2))
        return
      }
      if (method === "DELETE") {
        deleteBackup(this.paths, name)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    if (pathname.startsWith("/studio/api/")) {
      sendError(res, 404, "not_found", "Unknown API route")
      return
    }
    await this.#serveStatic(req, res, pathname)
  }

  async #readOpencodeConfig() {
    const target = this.connections.resolve("local")
    let file = null
    try {
      const configResponse = await requestJson(target, "GET", "/api/config")
      if (Array.isArray(configResponse.json)) {
        const documents = configResponse.json.filter((entry) => entry && entry.type === "document" && typeof entry.path === "string" && /\.jsonc?$/.test(entry.path))
        if (documents.length > 0) file = documents[documents.length - 1].path
      }
    } catch { /* fall back to the computed default path */ }
    if (!file) {
      if (this.settings.engine.isolatedHome) {
        file = path.join(this.paths.isolatedHome, "config", "opencode", "opencode.json")
      } else {
        const base = (this.env.XDG_CONFIG_HOME && this.env.XDG_CONFIG_HOME.trim()) ? this.env.XDG_CONFIG_HOME : path.join(this.settings.engine.env?.HOME || os.homedir(), ".config")
        file = path.join(base, "opencode", "opencode.json")
      }
    }
    let content = "{}"
    try { content = fs.readFileSync(file, "utf8") } catch { /* new file */ }
    return { file, content }
  }

  #runBackground(operation, start) {
    if (this.background.operation) return false
    this.background = { operation, error: null, startedAt: Date.now() }
    Promise.resolve().then(start)
      .then(() => { this.background = { operation: null, error: null, startedAt: null } })
      .catch((error) => {
        const message = redactText(error?.message || "Operation failed")
        this.background = { operation: null, error: message, startedAt: null }
        this.engine.lastError = message
        this.logger.error(operation + " failed: " + message)
      })
    return true
  }

  async #serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") { sendError(res, 405, "method_not_allowed", "Method not allowed"); return }
    let decoded
    try { decoded = decodeURIComponent(pathname) } catch { sendError(res, 400, "bad_request", "Malformed path"); return }
    if (decoded.includes("\0")) { sendError(res, 400, "bad_request", "Malformed path"); return }
    let relative = decoded.replace(/^\/+/, "")
    if (relative === "" || relative.endsWith("/")) relative += "index.html"
    const resolved = safeJoin(this.staticDir, relative)
    let file = resolved
    let exists = false
    if (file) {
      try { exists = fs.statSync(file).isFile() } catch { exists = false }
    }
    if (!exists) {
      const hasExtension = path.posix.extname(decoded) !== ""
      if (hasExtension) { sendError(res, 404, "not_found", "Not found"); return }
      file = safeJoin(this.staticDir, "index.html")
      if (!file || !existsSync(file)) { sendError(res, 503, "ui_missing", "The web UI bundle is missing. Run npm run build."); return }
    }
    const ext = path.extname(file).toLowerCase()
    const stat = fs.statSync(file)
    const isAsset = relative.startsWith("assets/") || relative.startsWith("icons/")
    const compressible = [".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".txt", ".map"].includes(ext)
    const acceptsGzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))
    const contentType = MIME[ext] || "application/octet-stream"
    if (acceptsGzip && compressible) {
      const key = file + ":" + stat.mtimeMs + ":" + stat.size
      let compressed = this.staticGzip.get(key)
      if (!compressed) {
        compressed = zlib.gzipSync(fs.readFileSync(file))
        if (this.staticGzip.size > 64) this.staticGzip.clear()
        this.staticGzip.set(key, compressed)
      }
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": compressed.length,
        "content-encoding": "gzip",
        "vary": "Accept-Encoding",
        "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
      })
      if (req.method === "HEAD") { res.end(); return }
      res.end(compressed)
      return
    }
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": stat.size,
      "vary": "Accept-Encoding",
      "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    })
    if (req.method === "HEAD") { res.end(); return }
    fs.createReadStream(file).pipe(res)
  }

  // ---------- websocket upgrade ----------

  async #handleUpgrade(req, socket, head) {
    let url
    try { url = new URL(req.url, "http://localhost") } catch { socket.destroy(); return }
    if (!this.hostAllowed(req) || !this.originAllowed(req)) { socket.destroy(); return }
    const match = /^\/studio\/ws\/conn\/([^/]+)\/pty\/([^/]+)$/.exec(url.pathname)
    if (!match) { socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); socket.destroy(); return }
    const auth = this.auth.authenticate(req)
    if (!auth.ok) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return }
    if (auth.via === "cookie") {
      const origin = req.headers.origin
      if (!origin || !this.originAllowed(req)) { socket.destroy(); return }
    }
    let connId, ptyId
    try {
      connId = decodeURIComponent(match[1])
      ptyId = decodeURIComponent(match[2])
    } catch { socket.destroy(); return }
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(ptyId)) { socket.destroy(); return }
    let target
    try { target = this.connections.resolve(connId) } catch { socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); socket.destroy(); return }
    await proxyPtyUpgrade({
      req,
      socket,
      head,
      target,
      ptyId,
      directory: url.searchParams.get("directory") || undefined,
      cursor: url.searchParams.get("cursor") || undefined,
      connections: this.connections,
      logger: this.logger,
    })
  }

  async openBrowser(url) {
    if (!this.settings.host.openBrowser) return
    openBrowserUrl(url)
  }
}

function sanitizeRestoredSettings(settings) {
  const next = mergeSettings(DEFAULT_SETTINGS, settings)
  const patch = sanitizeSettingsPatch(next)
  return mergeSettings(DEFAULT_SETTINGS, patch)
}
