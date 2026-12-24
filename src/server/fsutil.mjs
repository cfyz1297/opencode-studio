import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode })
  try { fs.chmodSync(dir, mode) } catch { /* best effort on filesystems without POSIX modes */ }
}

export function existsSync(file) {
  try { fs.accessSync(file); return true } catch { return false }
}

export function readTextIfExists(file) {
  try { return fs.readFileSync(file, "utf8") } catch { return null }
}

export function readJsonFile(file, fallback) {
  const text = readTextIfExists(file)
  if (text === null || text.trim() === "") return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

export function writeFileAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file), 0o700)
  const tmp = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex")
  const fd = fs.openSync(tmp, "w", mode)
  try {
    fs.writeFileSync(fd, data)
    try { fs.fchmodSync(fd, mode) } catch { /* ignore */ }
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

export function writeJsonAtomic(file, value, mode = 0o600) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n", mode)
}

export function removeIfExists(file) {
  try { fs.rmSync(file, { recursive: true, force: true }) } catch { /* ignore */ }
}

export function safeJoin(root, target) {
  const base = path.resolve(root)
  const resolved = path.resolve(base, target)
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null
  return resolved
}

export function fileSize(file) {
  try { return fs.statSync(file).size } catch { return 0 }
}
