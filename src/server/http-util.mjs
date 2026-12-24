import { redactText } from "../shared/redact.mjs"

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message || code)
    this.status = status
    this.code = code
    this.details = details
  }
}

export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  })
  res.end(payload)
}

export function sendError(res, status, code, message, details) {
  const body = { error: { code, message: message || code } }
  if (details !== undefined) body.error.details = details
  sendJson(res, status, body)
}

export function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0)
    if (declared > limitBytes) {
      reject(new HttpError(413, "payload_too_large", "Request body is too large"))
      req.resume()
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const fail = (error) => {
      if (done) return
      done = true
      reject(error)
    }
    req.on("data", (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limitBytes) {
        fail(new HttpError(413, "payload_too_large", "Request body is too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on("error", fail)
    req.on("aborted", () => fail(new HttpError(400, "request_aborted", "Request aborted")))
    req.on("close", () => {
      if (!done && !req.complete) fail(new HttpError(400, "request_aborted", "Request aborted"))
    })
  })
}

export async function readJson(req, limitBytes = 2 * 1024 * 1024) {
  const buffer = await readBody(req, limitBytes)
  if (buffer.length === 0) return {}
  const text = buffer.toString("utf8")
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object")
    return value
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON")
  }
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=")
    if (index === -1) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!key) continue
    try { out[key] = decodeURIComponent(value) } catch { out[key] = value }
  }
  return out
}

export function serializeCookie(name, value, options = {}) {
  const parts = [name + "=" + encodeURIComponent(value)]
  if (options.maxAge !== undefined) parts.push("Max-Age=" + Math.floor(options.maxAge))
  parts.push("Path=" + (options.path || "/"))
  parts.push("HttpOnly")
  parts.push("SameSite=" + (options.sameSite || "Strict"))
  if (options.secure) parts.push("Secure")
  return parts.join("; ")
}

export function requestIp(req) {
  return String(req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "")
}

export function clampString(value, max = 4096) {
  return typeof value === "string" ? value.slice(0, max) : ""
}

export function originOf(req) {
  return req.headers.origin || req.headers.referer || ""
}

export function securityHeaders(extra = {}) {
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(self), geolocation=(), payment=()",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...extra,
  }
}

export function redactedErrorMessage(error) {
  if (error instanceof HttpError) return error.message
  return redactText(error?.message || String(error))
}
