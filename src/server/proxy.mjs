import http from "node:http"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"
import { URL } from "node:url"
import { HttpError } from "./http-util.mjs"
import { redactText } from "../shared/redact.mjs"

const FORWARD_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "content-length",
  "range",
  "if-none-match",
  "if-modified-since",
  "x-opencode-directory",
  "x-opencode-ticket",
  "last-event-id",
]

const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "etag",
  "last-modified",
  "x-accel-buffering",
  "location",
]

function upstreamRequestOptions(target, method, pathWithQuery, extraHeaders = {}) {
  const base = new URL(target.baseUrl)
  const basePath = base.pathname.replace(/\/+$/, "")
  const suffix = pathWithQuery.startsWith("/") ? pathWithQuery : "/" + pathWithQuery
  const combined = basePath + suffix
  // Normalize through the URL parser so encoded traversal cannot produce a different origin.
  const finalUrl = new URL(combined, base.origin)
  if (finalUrl.origin !== base.origin) throw new HttpError(400, "invalid_path", "Invalid upstream path")
  if (basePath && !finalUrl.pathname.startsWith(basePath + "/")) throw new HttpError(400, "invalid_path", "Invalid upstream path")
  if (!finalUrl.pathname.startsWith((basePath || "") + "/api/")) {
    throw new HttpError(400, "invalid_path", "Only the OpenCode API can be proxied")
  }
  const headers = {}
  for (const [name, value] of Object.entries(extraHeaders)) if (value !== undefined) headers[name] = value
  headers["accept-encoding"] = "identity"
  headers["user-agent"] = "opencode-studio"
  if (target.authHeader) headers.authorization = target.authHeader
  const client = finalUrl.protocol === "https:" ? https : http
  return {
    client,
    url: finalUrl,
    options: {
      protocol: finalUrl.protocol,
      hostname: finalUrl.hostname,
      port: finalUrl.port || (finalUrl.protocol === "https:" ? 443 : 80),
      path: finalUrl.pathname + finalUrl.search,
      method,
      headers,
    },
  }
}

export function validateApiPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 16_384) return false
  if (!rawPath.startsWith("/api/")) return false
  if (/[\\\0\r\n]/.test(rawPath)) return false
  const pathOnly = rawPath.split("?")[0]
  for (const segment of pathOnly.split("/")) {
    let decoded
    try { decoded = decodeURIComponent(segment) } catch { return false }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) return false
    if (/[\u0000-\u001f\u007f]/.test(decoded)) return false
  }
  return true
}

export function proxyHttp(req, res, target, rawPath, logger, connectTimeoutMs = 15_000) {
  if (!validateApiPath(rawPath)) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { code: "invalid_path", message: "Invalid OpenCode API path" } }))
    return
  }
  let prepared
  try {
    const headers = {}
    for (const name of FORWARD_REQUEST_HEADERS) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name]
    }
    if (req.method !== "GET" && req.method !== "HEAD") headers["content-type"] = req.headers["content-type"] || "application/json"
    prepared = upstreamRequestOptions(target, req.method, rawPath, headers)
  } catch (error) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { code: "invalid_path", message: error.message } }))
    return
  }
  const { client, options } = prepared
  let finished = false
  const request = client.request(options, (upstream) => {
    const headers = {}
    for (const name of FORWARD_RESPONSE_HEADERS) {
      if (upstream.headers[name] !== undefined) headers[name] = upstream.headers[name]
    }
    headers["x-content-type-options"] = "nosniff"
    if (req.method === "GET" && rawPath.startsWith("/api/event")) {
      headers["cache-control"] = "no-cache, no-transform"
      headers["x-accel-buffering"] = "no"
    }
    res.writeHead(upstream.statusCode, headers)
    if (res.flushHeaders) res.flushHeaders()
    upstream.pipe(res)
    upstream.on("end", () => { finished = true })
    upstream.on("error", () => {
      if (!finished) res.destroy()
    })
  })
  request.on("socket", (socket) => {
    if (!socket.connecting) return
    const timer = setTimeout(() => request.destroy(new Error("Upstream connect timeout")), connectTimeoutMs)
    socket.once("connect", () => clearTimeout(timer))
    socket.once("close", () => clearTimeout(timer))
  })
  request.on("error", (error) => {
    logger?.debug("proxy error " + redactText(error?.message || error))
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify({ error: { code: "upstream_unreachable", message: "OpenCode server is unreachable" } }))
    } else {
      res.destroy()
    }
  })
  req.on("aborted", () => request.destroy())
  res.on("close", () => {
    if (!res.writableEnded) request.destroy()
  })
  if (req.method === "GET" || req.method === "HEAD") request.end()
  else req.pipe(request)
}

// Auxiliary JSON call used by the host itself (never accepts browser-provided URLs).
export async function requestJson(target, method, rawPath, { body, headers = {}, timeoutMs = 15_000, maxBytes = 16 * 1024 * 1024 } = {}) {
  const prepared = upstreamRequestOptions(target, method, rawPath, {
    accept: "application/json",
    ...(body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(JSON.stringify(body)) } : {}),
    ...headers,
  })
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      try { request.destroy() } catch { /* ignore */ }
      reject(error)
    }
    const request = prepared.client.request(prepared.options, (response) => {
      const chunks = []
      let size = 0
      response.on("data", (chunk) => {
        if (settled) return
        size += chunk.length
        if (size > maxBytes) { fail(new Error("Upstream response too large")); return }
        chunks.push(chunk)
      })
      response.on("end", () => {
        if (settled) return
        settled = true
        const text = Buffer.concat(chunks).toString("utf8")
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* plain text */ }
      resolve({ status: response.statusCode, headers: response.headers, text, json })
      })
      response.on("error", fail)
    })
    request.setTimeout(timeoutMs, () => fail(new Error("Upstream request timed out")))
    request.on("error", fail)
    if (body !== undefined) request.write(JSON.stringify(body))
    request.end()
  })
}

function parseUpgradeHeaders(buffer) {
  const index = buffer.indexOf("\r\n\r\n")
  if (index === -1) return null
  const head = buffer.subarray(0, index).toString("latin1")
  const rest = buffer.subarray(index + 4)
  const lines = head.split("\r\n")
  const statusLine = lines.shift() || ""
  const status = Number((statusLine.match(/^HTTP\/1\.[01]\s+(\d+)/) || [])[1] || 0)
  const headers = []
  for (const line of lines) {
    const colon = line.indexOf(":")
    if (colon === -1) continue
    headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()])
  }
  return { status, statusLine, headers, rest }
}

export function wsDefaultPort(protocol, port) {
  return Number(port) || (protocol === "wss:" ? 443 : 80)
}

export async function proxyPtyUpgrade({ req, socket, head, target, ptyId, directory, cursor, connections, logger, timeoutMs = 15_000 }) {
  const writeError = (status, code) => {
    if (socket.writable) {
      socket.write("HTTP/1.1 " + status + " " + code + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    }
    socket.destroy()
  }
  if (target.api && target.api === "v1") return writeError(501, "Not Implemented")
  const locationQuery = directory ? "?location[directory]=" + encodeURIComponent(directory) : ""
  let ticket
  try {
    const tokenResponse = await requestJson(target, "POST", "/api/pty/" + encodeURIComponent(ptyId) + "/connect-token" + locationQuery, {
      headers: { "x-opencode-ticket": "1" },
      timeoutMs: 10_000,
    })
    if (tokenResponse.status !== 200) return writeError(tokenResponse.status === 404 ? 404 : 502, "Bad Gateway")
    ticket = tokenResponse.json?.data?.ticket
    if (!ticket) return writeError(502, "Bad Gateway")
  } catch (error) {
    logger?.warn("PTY ticket failed: " + redactText(error?.message || error))
    return writeError(502, "Bad Gateway")
  }
  const base = new URL(target.baseUrl)
  const basePath = base.pathname.replace(/\/+$/, "")
  const wsProtocol = base.protocol === "https:" ? "wss:" : "ws:"
  const query = new URLSearchParams()
  query.set("ticket", ticket)
  if (cursor !== null && cursor !== undefined && cursor !== "") query.set("cursor", cursor)
  if (directory) query.set("location[directory]", directory)
  const upstreamUrl = new URL(basePath + "/api/pty/" + encodeURIComponent(ptyId) + "/connect?" + query.toString(), wsProtocol + "//" + base.host)
  const connectOptions = {
    host: upstreamUrl.hostname,
    port: wsDefaultPort(upstreamUrl.protocol, upstreamUrl.port),
  }
  const upstream = upstreamUrl.protocol === "wss:" ? tls.connect({ ...connectOptions, servername: upstreamUrl.hostname }) : net.connect(connectOptions)
  let settled = false
  const fail = (status, code) => {
    if (settled) return
    settled = true
    upstream.destroy()
    writeError(status, code)
  }
  const timer = setTimeout(() => fail(504, "Gateway Timeout"), timeoutMs)
  let handshakeBuffer = Buffer.alloc(0)
  const key = req.headers["sec-websocket-key"]
  const version = req.headers["sec-websocket-version"] || "13"
  const protocolHeader = req.headers["sec-websocket-protocol"]
  const requestLines = [
    "GET " + upstreamUrl.pathname + upstreamUrl.search + " HTTP/1.1",
    "Host: " + upstreamUrl.host,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: " + key,
    "Sec-WebSocket-Version: " + version,
    "Origin: " + base.origin,
  ]
  if (protocolHeader) requestLines.push("Sec-WebSocket-Protocol: " + protocolHeader)
  requestLines.push("User-Agent: opencode-studio", "", "")
  upstream.on("connect", () => upstream.write(requestLines.join("\r\n")))
  const onData = (chunk) => {
    if (settled) return
    handshakeBuffer = Buffer.concat([handshakeBuffer, chunk])
    if (handshakeBuffer.length > 32_768) return fail(502, "Bad Gateway")
    const parsed = parseUpgradeHeaders(handshakeBuffer)
    if (!parsed) return
    clearTimeout(timer)
    settled = true
    upstream.removeListener("data", onData)
    upstream.removeListener("close", onEarlyClose)
    if (parsed.status !== 101) {
      upstream.destroy()
      writeError(parsed.status || 502, "Bad Gateway")
      return
    }
    const responseHeaders = [parsed.statusLine]
    for (const [name, value] of parsed.headers) {
      if (/^sec-websocket-/i.test(name) || /^upgrade$/i.test(name) || /^connection$/i.test(name)) responseHeaders.push(name + ": " + value)
    }
    responseHeaders.push("", "")
    socket.write(responseHeaders.join("\r\n"))
    if (head && head.length) upstream.write(head)
    if (parsed.rest && parsed.rest.length) socket.write(parsed.rest)
    socket.setNoDelay?.(true)
    upstream.setNoDelay?.(true)
    socket.pipe(upstream)
    upstream.pipe(socket)
    socket.on("error", () => upstream.destroy())
    upstream.on("error", () => socket.destroy())
    socket.on("close", () => upstream.destroy())
    upstream.on("close", () => socket.destroy())
  }
  const onEarlyClose = () => fail(502, "Bad Gateway")
  upstream.on("data", onData)
  upstream.on("close", onEarlyClose)
  upstream.on("error", (error) => {
    clearTimeout(timer)
    logger?.debug("PTY upstream error " + redactText(error?.message || error))
    fail(502, "Bad Gateway")
  })
  socket.on("error", () => { upstream.destroy(); clearTimeout(timer) })
  socket.on("close", () => { upstream.destroy(); clearTimeout(timer) })
}
