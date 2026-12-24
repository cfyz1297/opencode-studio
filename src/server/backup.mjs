import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { decryptWithPassphrase, encryptWithPassphrase } from "./crypto-util.mjs"
import { ensureDir, safeJoin, writeFileAtomic } from "./fsutil.mjs"
import { HttpError } from "./http-util.mjs"

const FORMAT = "opencode-studio-backup"

function timestampName() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, "0")
  return "backup-" + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + "-" + pad(now.getMilliseconds()).padStart(3, "0") + "-" + crypto.randomBytes(3).toString("hex") + ".ocs.json"
}

export function createBackup({ paths, appVersion, settings, connections, passphrase }) {
  if (typeof passphrase !== "string" || passphrase.length < 8) throw new HttpError(400, "weak_passphrase", "Use a backup passphrase of at least 8 characters")
  ensureDir(paths.backupsDir, 0o700)
  const payload = {
    settings,
    connections: connections.rawForBackup(),
  }
  const envelope = {
    format: FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    appVersion,
    encrypted: encryptWithPassphrase(passphrase, payload),
  }
  const name = timestampName()
  const file = path.join(paths.backupsDir, name)
  writeFileAtomic(file, JSON.stringify(envelope, null, 2) + "\n", 0o600)
  return { name, createdAt: envelope.createdAt, sizeBytes: fs.statSync(file).size }
}

export function listBackups(paths) {
  ensureDir(paths.backupsDir, 0o700)
  let names = []
  try { names = fs.readdirSync(paths.backupsDir) } catch { return [] }
  return names
    .filter((name) => name.endsWith(".ocs.json"))
    .map((name) => {
      const file = path.join(paths.backupsDir, name)
      let stat
      try { stat = fs.statSync(file) } catch { return null }
      return { name, sizeBytes: stat.size, modifiedAt: stat.mtimeMs }
    })
    .filter(Boolean)
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
}

function safeBackupName(name) {
  const value = String(name || "")
  if (value !== path.basename(value) || !/^[A-Za-z0-9._-]+\.ocs\.json$/.test(value) || value.includes("..")) return null
  return value
}

export function readBackup(paths, name) {
  const valid = safeBackupName(name)
  const file = valid ? safeJoin(paths.backupsDir, valid) : null
  if (!file) throw new HttpError(400, "invalid_name", "Invalid backup name")
  let text
  try { text = fs.readFileSync(file, "utf8") } catch { throw new HttpError(404, "not_found", "Backup not found") }
  let data
  try { data = JSON.parse(text) } catch { throw new HttpError(400, "invalid_backup", "Backup file is not valid JSON") }
  return { file, data }
}

export function restoreBackup({ paths, data, passphrase, apply }) {
  if (!data || data.format !== FORMAT || data.version !== 1 || !data.encrypted) throw new HttpError(400, "invalid_backup", "Not an OpenCode Studio backup")
  let payload
  try {
    payload = decryptWithPassphrase(passphrase, data.encrypted)
  } catch {
    throw new HttpError(401, "bad_passphrase", "Wrong passphrase or corrupted backup")
  }
  if (!payload || typeof payload !== "object" || !payload.settings || typeof payload.settings !== "object" || Array.isArray(payload.settings)) throw new HttpError(400, "invalid_backup", "Backup content is incomplete")
  apply(payload)
  return { createdAt: data.createdAt || null, connections: Array.isArray(payload.connections) ? payload.connections.length : 0 }
}

export function deleteBackup(paths, name) {
  const valid = safeBackupName(name)
  const file = valid ? safeJoin(paths.backupsDir, valid) : null
  if (!file) throw new HttpError(400, "invalid_name", "Invalid backup name")
  try { fs.rmSync(file) } catch { throw new HttpError(404, "not_found", "Backup not found") }
}
