import fs from "node:fs"
import { ensureDir, readTextIfExists } from "./fsutil.mjs"
import { redactText } from "../shared/redact.mjs"

export class Logger {
  constructor(paths, options = {}) {
    this.paths = paths
    this.secrets = options.secrets ?? []
    this.quiet = options.quiet ?? false
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    ensureDir(paths.logsDir, 0o700)
    this.lines = []
  }

  addSecret(secret) {
    if (typeof secret === "string" && secret.length >= 4 && !this.secrets.includes(secret)) this.secrets.push(secret)
  }

  write(level, message, meta) {
    const ts = new Date().toISOString()
    let line = ts + " " + String(level).toUpperCase().padEnd(5) + " " + redactText(message, this.secrets)
    if (meta !== undefined) {
      try { line += " " + redactText(JSON.stringify(meta), this.secrets) } catch { /* ignore */ }
    }
    line = line.replace(/[\r\n]+/g, " ")
    this.lines.push(line)
    if (this.lines.length > 2000) this.lines.splice(0, this.lines.length - 2000)
    try {
      if (fs.existsSync(this.paths.logFile) && fs.statSync(this.paths.logFile).size > this.maxBytes) {
        fs.renameSync(this.paths.logFile, this.paths.logFile + ".1")
      }
      fs.appendFileSync(this.paths.logFile, line + "\n", { mode: 0o600 })
    } catch { /* logging must never break the host */ }
    if (!this.quiet) {
      const stream = level === "error" ? process.stderr : process.stdout
      try { stream.write(line + "\n") } catch { /* ignore */ }
    }
  }

  info(message, meta) { this.write("info", message, meta) }
  warn(message, meta) { this.write("warn", message, meta) }
  error(message, meta) { this.write("error", message, meta) }
  debug(message, meta) { if (process.env.OPENCODE_STUDIO_DEBUG) this.write("debug", message, meta) }

  recent(count = 200) {
    const text = readTextIfExists(this.paths.logFile)
    if (!text) return this.lines.slice(-count)
    return text.split("\n").filter(Boolean).slice(-count)
  }
}
