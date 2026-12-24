import { spawn, spawnSync } from "node:child_process"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { randomToken } from "./crypto-util.mjs"
import { HttpError } from "./http-util.mjs"
import { readTextLimited } from "./http-client.mjs"
import { checkEngineUpdate, installEngine, resolveBinary, runVersion } from "./opencode-installer.mjs"
import { parseVersion, compareVersions } from "../shared/versions.mjs"
import { ensureDir, existsSync, readTextIfExists, removeIfExists, writeFileAtomic } from "./fsutil.mjs"
import { saveSettings } from "./settings.mjs"
import { redactText } from "../shared/redact.mjs"

function freePort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, host, () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function waitForExit(promise, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    promise.then((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

function basicHeader(password) {
  return "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64")
}

function loopbackHost(host) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" ? host : "127.0.0.1"
}

export class EngineManager {
  constructor({ paths, getSettings, logger, env = process.env, install = installEngine, stopTimeoutMs = 6000, forceKillTimeoutMs = 2000, readyTimeoutMs = 45_000 }) {
    this.paths = paths
    this.getSettings = getSettings
    this.logger = logger
    this.env = env
    this.installFn = install
    this.stopTimeoutMs = stopTimeoutMs
    this.forceKillTimeoutMs = forceKillTimeoutMs
    this.readyTimeoutMs = readyTimeoutMs
    this.state = "stopped"
    this.baseUrl = null
    this.password = null
    this.port = null
    this.pid = null
    this.version = null
    this.binaryPath = null
    this.binarySource = null
    this.lastError = null
    this.startedAt = null
    this.child = null
    this.exitPromise = null
    this.startPromise = null
    this.opPromise = null
    this.stopRequested = false
    this.restartAttempts = 0
    this.restartTimer = null
    this.progress = null
    this.engineLines = []
    this.engineLogTimer = null
    this.updating = false
    ensureDir(paths.logsDir, 0o700)
    ensureDir(paths.engineDir, 0o700)
    ensureDir(paths.engineDownloads, 0o700)
  }

  status() {
    return {
      state: this.state,
      baseUrl: this.baseUrl,
      port: this.port,
      pid: this.pid,
      version: this.version,
      binaryPath: this.binaryPath,
      binarySource: this.binarySource,
      lastError: this.lastError,
      startedAt: this.startedAt,
      progress: this.progress,
      updating: this.updating,
      autoStart: this.getSettings().engine.autoStart,
      dataDir: this.getSettings().engine.isolatedHome ? this.paths.isolatedHome : null,
    }
  }

  connection() {
    if (this.state !== "running" || !this.baseUrl || !this.password) return null
    return { baseUrl: this.baseUrl, password: this.password }
  }

  logs(count = 200) {
    if (this.engineLogTimer) this.#flushEngineLog()
    const text = readTextIfExists(this.paths.engineLog)
    if (text) return text.split("\n").filter(Boolean).slice(-count)
    return this.engineLines.slice(-count)
  }

  #log(level, message, meta) {
    const line = redactText(String(message), [this.password].filter(Boolean))
    if (level === "error") this.logger.error("[engine] " + line, meta)
    else this.logger.info("[engine] " + line, meta)
  }

  #appendEngineLine(line) {
    const clean = redactText(line, [this.password].filter(Boolean)).slice(0, 4000)
    this.engineLines.push(clean)
    if (this.engineLines.length > 1000) this.engineLines.splice(0, this.engineLines.length - 1000)
    if (!this.engineLogTimer) {
      this.engineLogTimer = setTimeout(() => {
        this.engineLogTimer = null
        this.#writeEngineLog()
      }, 500)
    }
  }

  #writeEngineLog() {
    try { writeFileAtomic(this.paths.engineLog, this.engineLines.slice(-500).join("\n") + "\n", 0o600) } catch { /* ignore */ }
  }

  #flushEngineLog() {
    if (this.engineLogTimer) { clearTimeout(this.engineLogTimer); this.engineLogTimer = null }
    this.#writeEngineLog()
  }

  #setState(state, extra = {}) {
    this.state = state
    Object.assign(this, extra)
  }

  #serialize(operation) {
    const previous = this.opPromise || Promise.resolve()
    const run = previous.then(operation)
    const settled = run.then(() => {}, () => {})
    const marker = settled.finally(() => { if (this.opPromise === marker) this.opPromise = null })
    this.opPromise = marker
    return run
  }

  async install(options = {}) {
    return this.#serialize(async () => {
      this.progress = { phase: "starting", percent: 0 }
      try {
        const result = await this.installFn({
          paths: this.paths,
          settings: this.getSettings(),
          logger: this.logger,
          onProgress: (progress) => { this.progress = progress },
        })
        this.progress = null
        return result
      } catch (error) {
        this.progress = null
        throw new HttpError(502, "install_failed", redactText(error?.message || "OpenCode install failed"))
      }
    })
  }

  async #ensureBinary() {
    const settings = this.getSettings()
    let binary = resolveBinary(this.paths, settings, this.env)
    if (binary) {
      const parsed = parseVersion(binary.version)
      if (parsed && parsed.major >= 2) return binary
      // An OpenCode 1 binary cannot run the local V2 engine; only use it if explicitly configured.
      if (settings.engine.path) {
        throw new HttpError(409, "engine_too_old", "OpenCode 2 is required for the local engine; found " + binary.version)
      }
    }
    if (!settings.engine.autoInstall) {
      throw new HttpError(409, "engine_not_installed", "OpenCode is not installed. Install it from Settings or set an engine path.")
    }
    this.logger.info("[engine] OpenCode not found, downloading the latest release")
    this.progress = { phase: "starting", percent: 0 }
    try {
      const installed = await this.installFn({
        paths: this.paths,
        settings,
        logger: this.logger,
        onProgress: (progress) => { this.progress = progress },
      })
      this.progress = null
      binary = resolveBinary(this.paths, settings, this.env)
      if (!binary) binary = { path: installed.path, version: installed.version, source: "managed" }
    } catch (error) {
      this.progress = null
      throw new HttpError(502, "install_failed", redactText(error?.message || "Could not download OpenCode"))
    }
    const parsed = parseVersion(binary.version)
    if (!parsed || parsed.major < 2) throw new HttpError(409, "engine_too_old", "OpenCode 2 is required for the local engine")
    return binary
  }

  async start() {
    if (this.state === "running" && this.child) return this.status()
    if (this.startPromise) return this.startPromise
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    this.stopRequested = false
    this.startPromise = this.#doStart().finally(() => { this.startPromise = null })
    return this.startPromise
  }

  async #doStart() {
    this.#setState("starting", { lastError: null })
    let spawned = null
    try {
      const binary = await this.#ensureBinary()
      if (this.stopRequested) throw new HttpError(409, "cancelled", "Engine start was cancelled")
      const settings = this.getSettings()
      const host = loopbackHost(settings.engine.hostname || "127.0.0.1")
      const port = settings.engine.port > 0 ? settings.engine.port : await freePort(host)
      const password = randomToken(24)
      this.logger.addSecret(password)
      const isolated = Boolean(settings.engine.isolatedHome)
      if (isolated) {
        ensureDir(this.paths.isolatedHome, 0o700)
        for (const sub of ["data", "config", "cache", "state", "home"]) ensureDir(path.join(this.paths.isolatedHome, sub), 0o700)
      }
      const env = { ...this.env }
      delete env.OPENCODE_STUDIO_HOST_TOKEN
      env.OPENCODE_SERVER_PASSWORD = password
      env.OPENCODE_DISABLE_AUTOUPDATE = "1"
      Object.assign(env, settings.engine.env || {})
      env.OPENCODE_SERVER_PASSWORD = password
      if (isolated) {
        env.HOME = path.join(this.paths.isolatedHome, "home")
        env.XDG_DATA_HOME = path.join(this.paths.isolatedHome, "data")
        env.XDG_CONFIG_HOME = path.join(this.paths.isolatedHome, "config")
        env.XDG_CACHE_HOME = path.join(this.paths.isolatedHome, "cache")
        env.XDG_STATE_HOME = path.join(this.paths.isolatedHome, "state")
      }
      let cwd = settings.engine.cwd || os.homedir()
      if (!existsSync(cwd)) cwd = os.homedir()
      const args = ["serve", "--hostname", host, "--port", String(port), ...(settings.engine.extraArgs || [])]
      this.#log("info", "starting " + binary.version + " on " + host + ":" + port + " (" + binary.source + ")")
      spawned = spawn(binary.path, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
      this.child = spawned
      this.pid = spawned.pid ?? null
      this.binaryPath = binary.path
      this.binarySource = binary.source
      let stderrTail = ""
      this.exitPromise = new Promise((resolve) => {
        spawned.once("exit", (code, signal) => {
          resolve({ code, signal })
          this.#handleExit(spawned, code, signal)
        })
      })
      spawned.once("error", (error) => {
        this.lastError = "Failed to start OpenCode: " + error.message
      })
      const collect = (stream, isError) => {
        let buffer = ""
        stream.on("data", (chunk) => {
          buffer += chunk.toString("utf8")
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop()
          for (const line of lines) {
            if (!line.trim()) continue
            this.#appendEngineLine(line)
            if (isError) stderrTail = (stderrTail + line + "\n").slice(-2000)
          }
        })
      }
      collect(spawned.stdout, false)
      collect(spawned.stderr, true)
      const baseUrl = "http://" + (host === "::1" ? "[::1]" : host) + ":" + port
      const deadline = Date.now() + this.readyTimeoutMs
      let ready = false
      while (Date.now() < deadline) {
        if (this.stopRequested) throw new HttpError(409, "cancelled", "Engine start was cancelled")
        if (spawned.exitCode !== null || spawned.signalCode !== null) {
          throw new Error("OpenCode exited during startup (code " + spawned.exitCode + "). " + (stderrTail || this.lastError || "").trim().slice(-500))
        }
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 1500)
          try {
            const response = await fetch(baseUrl + "/api/info", {
              headers: { authorization: basicHeader(password), accept: "application/json" },
              signal: controller.signal,
            })
            if (response.ok) {
              const text = await readTextLimited(response, 1024 * 1024).catch(() => "")
              let body = null
              try { body = text ? JSON.parse(text) : null } catch { body = null }
              if (body && typeof body.version === "string") {
                this.#setState("running", {
                  baseUrl,
                  password,
                  port,
                  version: body.version,
                  startedAt: Date.now(),
                  lastError: null,
                  progress: null,
                })
                this.restartAttempts = 0
                this.#log("info", "OpenCode " + body.version + " is ready at " + baseUrl)
                ready = true
                break
              }
            } else {
              try { await response.body?.cancel() } catch { /* ignore */ }
            }
          } finally {
            clearTimeout(timer)
          }
        } catch { /* keep waiting */ }
        await sleep(250)
      }
      if (!ready) throw new Error("Timed out waiting for OpenCode to start")
      return this.status()
    } catch (error) {
      this.progress = null
      const message = redactText(error?.message || "Engine failed to start")
      this.lastError = message
      if (spawned && spawned.exitCode === null && spawned.signalCode === null) this.#kill(spawned, "SIGTERM")
      this.#flushEngineLog()
      this.child = null
      this.pid = null
      this.baseUrl = null
      this.password = null
      this.#setState("error", { lastError: message })
      if (error instanceof HttpError) throw error
      throw new HttpError(500, "engine_start_failed", message)
    }
  }

  #kill(child, signal) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      try { child.kill(signal) } catch { /* already gone */ }
    }
  }

  async stop() {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    this.stopRequested = true
    if (this.startPromise) {
      try { await this.startPromise } catch { /* start was cancelled */ }
    }
    const child = this.child
    if (!child) {
      this.#flushEngineLog()
      if (this.state !== "stopped") this.#setState("stopped", { baseUrl: null, password: null, port: null, pid: null })
      this.stopRequested = false
      return this.status()
    }
    this.#log("info", "stopping OpenCode")
    this.#kill(child, "SIGTERM")
    const exited = await waitForExit(this.exitPromise, this.stopTimeoutMs)
    if (!exited) {
      this.#log("warn", "OpenCode did not stop in time; killing it")
      this.#kill(child, "SIGKILL")
      await waitForExit(this.exitPromise, this.forceKillTimeoutMs)
    }
    this.child = null
    this.pid = null
    this.#setState("stopped", { baseUrl: null, password: null, port: null, startedAt: null })
    this.stopRequested = false
    return this.status()
  }

  #handleExit(child, code, signal) {
    this.#flushEngineLog()
    if (this.child !== child) return
    this.child = null
    this.pid = null
    this.baseUrl = null
    this.password = null
    if (this.stopRequested) return
    const message = "OpenCode exited unexpectedly (code " + code + ", signal " + signal + ")"
    this.lastError = message
    this.#log("error", message)
    const settings = this.getSettings()
    this.#setState("error", { lastError: message })
    if (settings.engine.autoRestart && this.restartAttempts < 5) {
      this.restartAttempts += 1
      const delay = Math.min(10_000, 1000 * 2 ** (this.restartAttempts - 1))
      this.#log("warn", "restarting OpenCode in " + Math.round(delay / 1000) + "s (attempt " + this.restartAttempts + ")")
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        this.start().catch((error) => this.#log("error", "restart failed: " + error.message))
      }, delay)
    }
  }

  async restart() {
    await this.stop()
    return this.start()
  }

  async update() {
    let result = null
    let failure = null
    try {
      result = await this.#serialize(async () => {
        this.updating = true
        try {
          await this.stop()
          this.progress = { phase: "starting", percent: 0 }
          const installed = await this.installFn({
            paths: this.paths,
            settings: this.getSettings(),
            logger: this.logger,
            onProgress: (progress) => { this.progress = progress },
          })
          this.progress = null
          return installed
        } finally {
          this.updating = false
        }
      })
    } catch (error) {
      // Keep the previous engine usable when a download/install fails mid-update.
      this.progress = null
      failure = new HttpError(502, "update_failed", redactText(error?.message || "OpenCode update failed"))
    }
    if (result?.path) {
      const currentSettings = this.getSettings()
      if (currentSettings.engine.path && currentSettings.engine.path !== result.path) {
        // The user had a custom binary configured; point it at the freshly installed managed copy so the update actually takes effect.
        currentSettings.engine.path = result.path
        try { saveSettings(this.paths, currentSettings) } catch { /* settings stay in memory for this run */ }
        this.logger.info("[engine] engine.path switched to updated " + result.path)
      }
    }
    if (this.getSettings().engine.autoStart && this.state !== "running") {
      try { await this.start() } catch (error) { this.lastError = error.message }
    }
    if (failure) throw failure
    return { ...result, status: this.status() }
  }

  async checkUpdate() {
    const current = this.version || resolveBinary(this.paths, this.getSettings(), this.env)?.version || null
    try {
      const result = await checkEngineUpdate(this.paths, this.getSettings(), current)
      return { ...result, current }
    } catch (error) {
      throw new HttpError(502, "update_check_failed", redactText(error?.message || "Could not check for updates"))
    }
  }
}
