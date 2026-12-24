import { redactText } from "../shared/redact.mjs"

function basicAuth(password) {
  return "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64")
}

/**
 * Background auto-updater for the managed OpenCode engine.
 * Checks shortly after startup and periodically after that, and installs a new release only while the
 * engine is running and no session is active. The Android shell launches the host as a foreground
 * service, so updates are picked up whenever the app is open (and on the first launch after a release).
 */
export class AutoUpdater {
  constructor({ engine, getSettings, logger, initialDelayMs = 8000, intervalMs = 6 * 60 * 60 * 1000, retryDelayMs = 15 * 60 * 1000, activeSessionCheck = null, fetchImpl = fetch, env = process.env }) {
    this.engine = engine
    this.getSettings = getSettings
    this.logger = logger
    this.initialDelayMs = initialDelayMs
    this.intervalMs = intervalMs
    this.retryDelayMs = retryDelayMs
    this.activeSessionCheck = activeSessionCheck
    this.fetchImpl = fetchImpl
    this.env = env
    this.timer = null
    this.stopped = true
    this.running = false
    this.lastCheckAt = 0
    this.lastResult = null
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    this.#schedule(this.initialDelayMs)
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Settings changed (for example auto-update was just enabled in the UI): check soon. */
  kick() {
    if (this.stopped) return
    const updates = this.getSettings()?.updates || {}
    if (!updates.autoUpdate) return
    this.#schedule(1500)
  }

  #schedule(ms) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.runOnce()
        .then((result) => {
          const delay = Number(result?.nextDelayMs) || this.intervalMs
          if (!this.stopped) this.#schedule(delay)
        })
        .catch(() => { if (!this.stopped) this.#schedule(this.retryDelayMs) })
    }, Math.max(0, ms))
    this.timer.unref?.()
  }

  async #activeSessionIds() {
    if (this.activeSessionCheck) return this.activeSessionCheck()
    const connection = typeof this.engine.connection === "function" ? this.engine.connection() : null
    if (!connection?.baseUrl) return null
    try {
      const headers = { accept: "application/json" }
      if (connection.password) headers.authorization = basicAuth(connection.password)
      const response = await this.fetchImpl(connection.baseUrl + "/api/session/active", {
        headers,
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) return null
      const body = await response.json()
      const data = body?.data
      if (!data || typeof data !== "object") return null
      return Object.keys(data)
    } catch {
      return null
    }
  }

  /**
   * Runs one check/update cycle. Exposed for tests and for a manual trigger.
   * Returns { action, nextDelayMs?, ... } and never throws for expected conditions.
   */
  async runOnce() {
    const updates = this.getSettings()?.updates || {}
    if (!updates.autoUpdate) return { action: "disabled" }
    if (this.running) return { action: "busy" }
    this.running = true
    try {
      if (this.engine.updating || this.engine.state !== "running") return { action: "engine-not-ready", nextDelayMs: 10000 }
      const check = await this.engine.checkUpdate()
      this.lastCheckAt = Date.now()
      if (!check.updateAvailable) {
        this.lastResult = { action: "up-to-date", current: check.current, latest: check.latest }
        return { ...this.lastResult, nextDelayMs: this.intervalMs }
      }
      const active = await this.#activeSessionIds()
      if (active === null) {
        this.lastResult = { action: "active-unknown", latest: check.latest, nextDelayMs: this.retryDelayMs }
        return this.lastResult
      }
      if (active.length > 0) {
        this.logger?.info?.("[update] OpenCode " + check.latest + " is available; waiting for " + active.length + " active session(s)")
        this.lastResult = { action: "busy-sessions", latest: check.latest, sessions: active.length, nextDelayMs: this.retryDelayMs }
        return this.lastResult
      }
      if (this.engine.updating || this.engine.state !== "running") return { action: "engine-not-ready", nextDelayMs: 10000 }
      this.logger?.info?.("[update] auto-updating OpenCode " + (check.current || "?") + " -> " + check.latest)
      const result = await this.engine.update()
      const version = result?.version || result?.status?.version || check.latest
      this.logger?.info?.("[update] OpenCode updated to " + version)
      this.lastResult = { action: "updated", previous: check.current || null, latest: check.latest, version }
      return { ...this.lastResult, nextDelayMs: this.intervalMs }
    } catch (error) {
      const message = redactText(error?.message || String(error))
      this.logger?.warn?.("[update] auto-update failed: " + message)
      this.lastResult = { action: "error", error: message, nextDelayMs: this.retryDelayMs }
      return this.lastResult
    } finally {
      this.running = false
    }
  }
}
