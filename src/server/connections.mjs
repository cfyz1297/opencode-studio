import net from "node:net"
import { randomToken } from "./crypto-util.mjs"
import { decryptJson, encryptJson } from "./crypto-util.mjs"
import { HttpError } from "./http-util.mjs"
import { readTextLimited } from "./http-client.mjs"
import { readJsonFile, writeJsonAtomic } from "./fsutil.mjs"

const BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
])

const BLOCKED_IPS = new net.BlockList()
BLOCKED_IPS.addSubnet("169.254.0.0", 16, "ipv4")
BLOCKED_IPS.addSubnet("fe80::", 10, "ipv6")
// IPv4-mapped IPv6 addresses must be blocked too: URL parsers canonicalize them.
BLOCKED_IPS.addSubnet("::ffff:169.254.0.0", 112, "ipv6")
BLOCKED_IPS.addAddress("100.100.100.200", "ipv4")
BLOCKED_IPS.addAddress("::ffff:100.100.100.200", "ipv6")
BLOCKED_IPS.addAddress("fd00:ec2::254", "ipv6")

export function isBlockedHost(input) {
  const host = String(input || "").trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "")
  if (!host) return false
  if (BLOCKED_HOSTS.has(host)) return true
  const family = net.isIP(host)
  if (family === 4) return BLOCKED_IPS.check(host, "ipv4")
  if (family === 6) return BLOCKED_IPS.check(host, "ipv6")
  return false
}

export function normalizeServerUrl(input) {
  let url
  try {
    url = new URL(String(input || "").trim())
  } catch {
    throw new HttpError(400, "invalid_url", "Enter a valid http(s) URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new HttpError(400, "invalid_url", "Only http:// and https:// servers are supported")
  if (url.username || url.password) throw new HttpError(400, "invalid_url", "Put the password in the password field, not in the URL")
  if (url.hash) url.hash = ""
  if (isBlockedHost(url.hostname)) throw new HttpError(400, "blocked_target", "This host is not allowed")
  url.pathname = url.pathname.replace(/\/+$/, "")
  return url.toString().replace(/\/$/, "")
}

export function basicAuthHeader(username, password) {
  return "Basic " + Buffer.from((username || "opencode") + ":" + (password || ""), "utf8").toString("base64")
}

async function fetchProbeJson(url, options, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: "manual" })
    let json = null
    if (response.ok && (response.headers.get("content-type") || "").includes("application/json")) {
      const text = await readTextLimited(response, 1024 * 1024)
      try { json = text ? JSON.parse(text) : null } catch { json = null }
    } else {
      try { await response.body?.cancel() } catch { /* ignore */ }
    }
    return { response, json }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeServer({ url, username, password, timeoutMs }) {
  const normalized = normalizeServerUrl(url)
  const headers = { accept: "application/json" }
  if (password) headers.authorization = basicAuthHeader(username || "opencode", password)
  const info = { url: normalized, api: null, version: null, hostname: null, error: null, authRequired: false }
  try {
    let probe = await fetchProbeJson(normalized + "/api/info", { headers, redirect: "manual" }, timeoutMs)
    const response = probe.response
    if (response.status === 401) info.authRequired = true
    const body = probe.json
    if (response.ok && body && typeof body === "object" && typeof body.version === "string" && ("urls" in body || "pid" in body || "capabilities" in body || "hostname" in body)) {
      info.api = "v2"
      info.version = body.version
      info.hostname = body.hostname ?? null
      return info
    }
    // V1 servers answer /global/health with JSON and serve HTML for unknown routes.
    probe = await fetchProbeJson(normalized + "/global/health", { headers, redirect: "manual" }, timeoutMs)
    const healthResponse = probe.response
    const health = probe.json
    if (healthResponse.status === 401) info.authRequired = true
    if (healthResponse.ok && health && typeof health === "object" && (health.healthy === true || typeof health.version === "string")) {
      info.api = "v1"
      info.version = health.version || "1.x"
      return info
    }
    if (healthResponse.status === 401 || info.authRequired) info.error = "auth_failed"
    else if (healthResponse.status >= 300 && healthResponse.status < 400) info.error = "redirected"
    else info.error = "unreachable_or_not_opencode"
  } catch (error) {
    info.error = error?.name === "AbortError" ? "timeout" : "unreachable"
  }
  return info
}

export class ConnectionStore {
  constructor(paths, masterKey, engine, logger) {
    this.paths = paths
    this.masterKey = masterKey
    this.engine = engine
    this.logger = logger
    this.connections = this.#load()
  }

  #load() {
    const stored = readJsonFile(this.paths.connections, null)
    if (!stored) return []
    try {
      const decoded = decryptJson(this.masterKey, stored)
      return Array.isArray(decoded.connections) ? decoded.connections : []
    } catch {
      this.logger?.warn("connections file could not be decrypted; starting with an empty list")
      return []
    }
  }

  #save() {
    writeJsonAtomic(this.paths.connections, encryptJson(this.masterKey, { v: 1, connections: this.connections }), 0o600)
  }

  #public(connection) {
    return {
      id: connection.id,
      kind: "remote",
      name: connection.name,
      url: connection.url,
      username: connection.username,
      api: connection.api ?? "auto",
      passwordSet: Boolean(connection.password),
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    }
  }

  localInfo() {
    const status = this.engine.status()
    return {
      id: "local",
      kind: "local",
      name: "This computer",
      url: status.baseUrl,
      username: "opencode",
      api: "v2",
      passwordSet: false,
      status: status.state,
      version: status.version,
      pid: status.pid,
      binaryPath: status.binaryPath,
      binarySource: status.binarySource,
      lastError: status.lastError,
      managed: true,
    }
  }

  list() {
    return [this.localInfo(), ...this.connections.map((connection) => this.#public(connection))]
  }

  listPublic() {
    return this.list().map(({ ...rest }) => rest)
  }

  find(id) {
    if (id === "local") return { id: "local", kind: "local" }
    return this.connections.find((connection) => connection.id === id) ?? null
  }

  async add(input) {
    const name = String(input?.name || "").trim().slice(0, 80) || "OpenCode server"
    const url = normalizeServerUrl(input?.url)
    const username = String(input?.username || "opencode").slice(0, 80)
    const password = typeof input?.password === "string" ? input.password : ""
    const api = input?.api === "v1" || input?.api === "v2" ? input.api : "auto"
    const now = Date.now()
    const connection = { id: "conn_" + randomToken(8), name, url, username, password, api, createdAt: now, updatedAt: now }
    this.connections.push(connection)
    this.#save()
    return this.#public(connection)
  }

  async update(id, input) {
    const connection = this.connections.find((item) => item.id === id)
    if (!connection) throw new HttpError(404, "not_found", "Connection not found")
    if (input?.name !== undefined) connection.name = String(input.name).trim().slice(0, 80) || connection.name
    if (input?.url !== undefined) connection.url = normalizeServerUrl(input.url)
    if (input?.username !== undefined) connection.username = String(input.username || "opencode").slice(0, 80)
    if (typeof input?.password === "string" && input.password !== "") connection.password = input.password
    if (input?.clearPassword === true) connection.password = ""
    if (input?.api === "v1" || input?.api === "v2" || input?.api === "auto") connection.api = input.api
    connection.updatedAt = Date.now()
    this.#save()
    return this.#public(connection)
  }

  remove(id) {
    const index = this.connections.findIndex((item) => item.id === id)
    if (index === -1) throw new HttpError(404, "not_found", "Connection not found")
    this.connections.splice(index, 1)
    this.#save()
  }

  async test(idOrInput) {
    let target
    if (typeof idOrInput === "string") {
      if (idOrInput === "local") {
        const status = this.engine.status()
        if (status.state !== "running") return { ok: false, error: "not_running", api: "v2", url: status.baseUrl }
        return { ok: true, api: "v2", version: status.version, url: status.baseUrl }
      }
      const connection = this.connections.find((item) => item.id === idOrInput)
      if (!connection) throw new HttpError(404, "not_found", "Connection not found")
      target = { url: connection.url, username: connection.username, password: connection.password }
    } else {
      target = { url: idOrInput?.url, username: idOrInput?.username || "opencode", password: idOrInput?.password || "" }
    }
    const info = await probeServer(target)
    const forced = typeof idOrInput === "object" ? idOrInput?.api : undefined
    if (info.api && forced && forced !== "auto" && forced !== info.api) info.error = "api_mismatch"
    return {
      ok: !info.error,
      api: info.api,
      version: info.version,
      hostname: info.hostname,
      url: info.url,
      error: info.error,
    }
  }

  // Internal target for the proxy. Never expose the result to the browser.
  resolve(id) {
    if (id === "local") {
      const connection = this.engine.connection()
      if (!connection) throw new HttpError(503, "engine_not_running", "The local OpenCode engine is not running")
      return { baseUrl: connection.baseUrl, authHeader: basicAuthHeader("opencode", connection.password), api: "v2", isLocal: true }
    }
    const connection = this.connections.find((item) => item.id === id)
    if (!connection) throw new HttpError(404, "not_found", "Connection not found")
    const api = connection.api && connection.api !== "auto" ? connection.api : null
    return {
      baseUrl: connection.url,
      authHeader: connection.password ? basicAuthHeader(connection.username, connection.password) : null,
      api,
      isLocal: false,
    }
  }

  resolvedApi(id) {
    if (id === "local") return "v2"
    const connection = this.connections.find((item) => item.id === id)
    if (!connection) return null
    return connection.api && connection.api !== "auto" ? connection.api : null
  }

  async detectAndSave(id) {
    const connection = this.connections.find((item) => item.id === id)
    if (!connection) throw new HttpError(404, "not_found", "Connection not found")
    const result = await this.test(id)
    if (result.ok && connection.api === "auto" && result.api) {
      connection.api = result.api
      connection.updatedAt = Date.now()
      this.#save()
    }
    return result
  }

  rawForBackup() {
    return this.connections.map((connection) => ({ ...connection }))
  }

  replaceFromBackup(list) {
    const next = []
    for (const item of Array.isArray(list) ? list : []) {
      try {
        const url = normalizeServerUrl(item.url)
        next.push({
          id: typeof item.id === "string" && item.id.startsWith("conn_") ? item.id : "conn_" + randomToken(8),
          name: String(item.name || "OpenCode server").slice(0, 80),
          url,
          username: String(item.username || "opencode").slice(0, 80),
          password: typeof item.password === "string" ? item.password : "",
          api: item.api === "v1" || item.api === "v2" ? item.api : "auto",
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Date.now(),
        })
      } catch { /* skip malformed entries */ }
    }
    this.connections = next
    this.#save()
  }
}
