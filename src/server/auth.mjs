import { randomToken, safeEqual, sha256Hex } from "./crypto-util.mjs"
import { readJsonFile, writeJsonAtomic } from "./fsutil.mjs"
import { HttpError, parseCookies, requestIp, serializeCookie } from "./http-util.mjs"

export const SESSION_COOKIE = "ocstudio_session"
export const CSRF_HEADER = "x-ocstudio-request"

export class RateLimiter {
  constructor({ windowMs = 60_000, max = 10 } = {}) {
    this.windowMs = windowMs
    this.max = max
    this.entries = new Map()
  }

  check(key) {
    const now = Date.now()
    const entry = this.entries.get(key)
    if (!entry || now - entry.start > this.windowMs) {
      this.entries.set(key, { start: now, count: 0 })
      return { allowed: true, retryAfterMs: 0 }
    }
    if (entry.count >= this.max) return { allowed: false, retryAfterMs: this.windowMs - (now - entry.start) }
    return { allowed: true, retryAfterMs: 0 }
  }

  hit(key) {
    const now = Date.now()
    const entry = this.entries.get(key)
    if (!entry || now - entry.start > this.windowMs) this.entries.set(key, { start: now, count: 1 })
    else entry.count += 1
    this.prune()
  }

  prune() {
    if (this.entries.size < 500) return
    const cutoff = Date.now() - this.windowMs
    for (const [key, entry] of this.entries) if (entry.start < cutoff) this.entries.delete(key)
  }
}

export class AuthService {
  constructor(paths, logger, options = {}) {
    this.paths = paths
    this.logger = logger
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000
    this.codeTtlMs = options.codeTtlMs ?? 5 * 60 * 1000
    this.loginLimiter = new RateLimiter({ windowMs: 60_000, max: 12 })
    this.pairLimiter = new RateLimiter({ windowMs: 60_000, max: 20 })
    this.codes = new Map() // sha256(code) -> { kind, expiresAt, deviceHint? }
    this.sessions = new Map() // sha256(token) -> record
    this.devices = new Map()
    this.hostToken = this.#loadHostToken()
    this.#loadState()
  }

  #loadHostToken() {
    const existing = readJsonFile(this.paths.hostToken, null)
    if (existing && typeof existing.token === "string" && existing.token.length >= 32) return existing.token
    const token = randomToken(32)
    writeJsonAtomic(this.paths.hostToken, { token, createdAt: Date.now() }, 0o600)
    return token
  }

  #loadState() {
    const stored = readJsonFile(this.paths.sessions, { sessions: [], devices: [] })
    const now = Date.now()
    for (const record of stored.sessions || []) {
      if (record && typeof record.hash === "string" && record.expiresAt > now) this.sessions.set(record.hash, record)
    }
    for (const device of stored.devices || []) {
      if (device && typeof device.id === "string") this.devices.set(device.id, device)
    }
  }

  #persist() {
    writeJsonAtomic(
      this.paths.sessions,
      { sessions: [...this.sessions.values()], devices: [...this.devices.values()] },
      0o600,
    )
  }

  issueLoginCode(options = {}) {
    const code = randomToken(24)
    const now = Date.now()
    for (const [hash, entry] of this.codes) if (!entry || entry.expiresAt <= now) this.codes.delete(hash)
    this.codes.set(sha256Hex(code), {
      kind: options.kind ?? "login",
      expiresAt: now + (options.ttlMs ?? this.codeTtlMs),
      deviceHint: options.deviceHint,
    })
    return code
  }

  createPairingCode(options = {}) {
    return this.issueLoginCode({ kind: "pair", ttlMs: options.ttlMs ?? this.codeTtlMs, deviceHint: options.deviceHint })
  }

  #consumeCode(code, expectedKind, req) {
    const ip = requestIp(req)
    const limit = expectedKind === "pair" ? this.pairLimiter : this.loginLimiter
    const status = limit.check(ip)
    if (!status.allowed) throw new HttpError(429, "rate_limited", "Too many attempts; try again later", { retryAfterMs: status.retryAfterMs })
    limit.hit(ip)
    if (typeof code !== "string" || code.length < 16 || code.length > 256) throw new HttpError(401, "invalid_code", "Invalid or expired code")
    const hash = sha256Hex(code)
    const entry = this.codes.get(hash)
    if (!entry || entry.expiresAt < Date.now() || (entry.kind !== expectedKind && expectedKind === "pair")) {
      throw new HttpError(401, "invalid_code", "Invalid or expired code")
    }
    if (entry.kind !== expectedKind) throw new HttpError(401, "invalid_code", "Invalid or expired code")
    // Login codes are one-time; logout leaves the session until revoked.
    this.codes.delete(hash)
    return entry
  }

  #issueSession({ deviceId, ip, userAgent }) {
    this.#pruneSessions()
    const token = randomToken(32)
    const record = {
      hash: sha256Hex(token),
      createdAt: Date.now(),
      expiresAt: Date.now() + this.sessionTtlMs,
      deviceId: deviceId ?? null,
      ip,
      userAgent: typeof userAgent === "string" ? userAgent.slice(0, 200) : null,
    }
    this.sessions.set(record.hash, record)
    this.#persist()
    return { token, record }
  }

  loginWithCode(code, req, options = {}) {
    this.#consumeCode(code, "login", req)
    return this.#issueSession({ ip: requestIp(req), userAgent: req.headers["user-agent"] })
  }

  pairDevice(code, req, options = {}) {
    const entry = this.#consumeCode(code, "pair", req)
    const id = "dev_" + randomToken(8)
    const device = {
      id,
      name: String(options.name || entry.deviceHint || "Paired device").slice(0, 80),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      ip: requestIp(req),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 200),
    }
    this.devices.set(id, device)
    const session = this.#issueSession({ deviceId: id, ip: device.ip, userAgent: device.userAgent })
    this.#persist()
    return { ...session, device }
  }

  authenticate(req) {
    const authHeader = req.headers.authorization
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim()
      if (token && safeEqual(token, this.hostToken)) return { ok: true, via: "bearer" }
      return { ok: false }
    }
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[SESSION_COOKIE]
    if (!token) return { ok: false }
    const record = this.sessions.get(sha256Hex(token))
    if (!record || record.expiresAt < Date.now()) {
      if (record) { this.sessions.delete(sha256Hex(token)); this.#persist() }
      return { ok: false }
    }
    if (record.deviceId) {
      const device = this.devices.get(record.deviceId)
      if (!device) return { ok: false }
      device.lastSeenAt = Date.now()
    }
    return { ok: true, via: "cookie", record }
  }

  logout(req) {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[SESSION_COOKIE]
    if (token) {
      this.sessions.delete(sha256Hex(token))
      this.#persist()
    }
  }

  cookieFor(res, token, secure) {
    res.setHeader("set-cookie", serializeCookie(SESSION_COOKIE, token, { maxAge: this.sessionTtlMs / 1000, secure }))
  }

  clearCookie(res, secure) {
    res.setHeader("set-cookie", serializeCookie(SESSION_COOKIE, "", { maxAge: 0, secure }))
  }

  listSessions() {
    if (this.#pruneSessions()) this.#persist()
    return [...this.sessions.values()].map((record) => ({
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      deviceId: record.deviceId,
      ip: record.ip,
      userAgent: record.userAgent,
    }))
  }

  listDevices() {
    return [...this.devices.values()]
  }

  revokeDevice(id) {
    this.devices.delete(id)
    for (const [hash, record] of this.sessions) {
      if (record.deviceId === id) this.sessions.delete(hash)
    }
    this.#persist()
  }

  revokeAllSessions() {
    this.sessions.clear()
    this.#persist()
  }

  #pruneSessions() {
    const now = Date.now()
    let removed = false
    for (const [hash, record] of this.sessions) {
      if (!record || record.expiresAt <= now) {
        this.sessions.delete(hash)
        removed = true
      }
    }
    return removed
  }
}
