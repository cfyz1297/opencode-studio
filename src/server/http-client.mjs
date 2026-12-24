import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"

export class DownloadError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class ResponseTooLargeError extends Error {
  constructor(maxBytes) {
    super("Response is larger than " + maxBytes + " bytes")
    this.name = "ResponseTooLargeError"
    this.code = "response_too_large"
  }
}

// Reads a fetch Response as UTF-8 text while enforcing a hard byte limit.
export async function readTextLimited(response, maxBytes) {
  if (Number(response.headers.get("content-length") || 0) > maxBytes) {
    try { await response.body?.cancel() } catch { /* ignore */ }
    throw new ResponseTooLargeError(maxBytes)
  }
  const reader = response.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw new ResponseTooLargeError(maxBytes)
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join("")
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

export async function fetchJson(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000)
  try {
    const response = await fetch(url, {
      headers: { "user-agent": "opencode-studio", accept: "application/json", ...(options.headers || {}) },
      signal: controller.signal,
      redirect: "follow",
    })
    if (!response.ok) {
      try { await response.body?.cancel() } catch { /* ignore */ }
      throw new Error("HTTP " + response.status + " for " + new URL(url).hostname)
    }
    const text = await readTextLimited(response, options.maxBytes ?? 2 * 1024 * 1024)
    return text ? JSON.parse(text) : null
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchText(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000)
  try {
    const response = await fetch(url, {
      headers: { "user-agent": "opencode-studio", ...(options.headers || {}) },
      signal: controller.signal,
      redirect: "follow",
    })
    if (!response.ok) {
      try { await response.body?.cancel() } catch { /* ignore */ }
      throw new Error("HTTP " + response.status + " for " + new URL(url).hostname)
    }
    return await readTextLimited(response, options.maxBytes ?? 2 * 1024 * 1024)
  } finally {
    clearTimeout(timer)
  }
}

// Streams a URL to a file with a hard size cap, redirect limit and incremental SHA-256.
export function downloadFile(url, destination, options = {}) {
  const maxBytes = options.maxBytes ?? 700 * 1024 * 1024
  const maxRedirects = options.maxRedirects ?? 4
  const timeoutMs = options.timeoutMs ?? 60_000
  const onProgress = options.onProgress || (() => {})
  const fs = requireFs()
  return new Promise((resolve, reject) => {
    let redirects = 0
    let aborted = false
    const attempt = (currentUrl) => {
      let parsed
      try { parsed = new URL(currentUrl) } catch { reject(new DownloadError("invalid_url", "Invalid download URL")); return }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") { reject(new DownloadError("invalid_url", "Unsupported download protocol")); return }
      const client = parsed.protocol === "https:" ? https : http
      const request = client.get(parsed, {
        headers: { "user-agent": "opencode-studio", accept: "application/octet-stream, */*", ...(options.headers || {}) },
        timeout: timeoutMs,
      }, (response) => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
          response.resume()
          redirects += 1
          if (redirects > maxRedirects) { reject(new DownloadError("too_many_redirects", "Too many redirects")); return }
          let next
          try { next = new URL(response.headers.location, currentUrl) } catch { reject(new DownloadError("invalid_url", "Invalid redirect URL")); return }
          if (next.protocol !== "https:" && next.protocol !== "http:") { reject(new DownloadError("invalid_url", "Invalid redirect")); return }
          // Never let an HTTPS download downgrade to plain HTTP.
          if (parsed.protocol === "https:" && next.protocol !== "https:") { reject(new DownloadError("invalid_redirect", "Refusing to downgrade download to HTTP")); return }
          attempt(next.toString())
          return
        }
        if (response.statusCode !== 200) {
          response.resume()
          reject(new DownloadError("http_error", "Download failed with HTTP " + response.statusCode))
          return
        }
        const total = Number(response.headers["content-length"] || 0)
        if (total > maxBytes) { response.resume(); reject(new DownloadError("too_large", "Download is larger than allowed")); return }
        const hash = crypto.createHash("sha256")
        const file = fs.createWriteStream(destination, { mode: 0o600 })
        let received = 0
        let failed = false
        const fail = (error) => {
          if (failed) return
          failed = true
          aborted = true
          response.destroy()
          const cleanup = () => {
            try { fs.unlinkSync(destination) } catch { /* ignore cleanup errors */ }
            reject(error)
          }
          if (file.closed) cleanup()
          else {
            file.once("close", cleanup)
            file.destroy()
          }
        }
        response.on("data", (chunk) => {
          received += chunk.length
          if (received > maxBytes) { fail(new DownloadError("too_large", "Download is larger than allowed")); return }
          hash.update(chunk)
          if (!file.write(chunk)) {
            response.pause()
            file.once("drain", () => response.resume())
          }
          onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : null })
        })
        response.on("error", (error) => fail(new DownloadError("network", error.message)))
        response.on("aborted", () => fail(new DownloadError("aborted", "Download aborted")))
        file.on("error", (error) => fail(new DownloadError("file", error.message)))
        response.on("end", () => {
          if (failed) return
          file.end()
        })
        file.on("finish", () => {
          resolve({ size: received, sha256: hash.digest("hex"), url: currentUrl })
        })
      })
      request.on("timeout", () => request.destroy(new DownloadError("timeout", "Download timed out")))
      request.on("error", (error) => {
        if (!aborted) reject(error instanceof DownloadError ? error : new DownloadError("network", error.message))
      })
    }
    attempt(url)
  })
}

let fsRef
function requireFs() {
  if (!fsRef) fsRef = fs
  return fsRef
}
