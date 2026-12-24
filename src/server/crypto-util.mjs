import crypto from "node:crypto"
import path from "node:path"
import { ensureDir, readTextIfExists, writeFileAtomic } from "./fsutil.mjs"

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url")
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex")
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) {
    // Burn a comparison so a length mismatch is not a cheap timing oracle.
    crypto.timingSafeEqual(left, left)
    return false
  }
  return crypto.timingSafeEqual(left, right)
}

export function loadOrCreateMasterKey(file) {
  const existing = readTextIfExists(file)
  if (existing) {
    const key = Buffer.from(existing.trim(), "base64")
    if (key.length === 32) return key
  }
  ensureDir(path.dirname(file), 0o700)
  const key = crypto.randomBytes(32)
  writeFileAtomic(file, key.toString("base64") + "\n", 0o600)
  return key
}

export function encryptJson(key, value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const plaintext = Buffer.from(JSON.stringify(value), "utf8")
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { v: 1, iv: iv.toString("base64"), tag: tag.toString("base64"), data: encrypted.toString("base64") }
}

export function decryptJson(key, envelope) {
  if (!envelope || envelope.v !== 1) throw new Error("Unsupported encrypted payload")
  const iv = Buffer.from(envelope.iv, "base64")
  const tag = Buffer.from(envelope.tag, "base64")
  const data = Buffer.from(envelope.data, "base64")
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(data), decipher.final()])
  return JSON.parse(plaintext.toString("utf8"))
}

export function scryptKey(passphrase, salt, params = { N: 16384, r: 8, p: 1 }) {
  return crypto.scryptSync(String(passphrase), salt, 32, { N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 })
}

export function encryptWithPassphrase(passphrase, value) {
  const salt = crypto.randomBytes(16)
  const key = scryptKey(passphrase, salt)
  return { v: 1, kdf: "scrypt", salt: salt.toString("base64"), ...encryptJson(key, value) }
}

export function decryptWithPassphrase(passphrase, envelope) {
  if (!envelope || envelope.v !== 1 || envelope.kdf !== "scrypt") throw new Error("Unsupported backup format")
  const key = scryptKey(passphrase, Buffer.from(envelope.salt, "base64"))
  return decryptJson(key, envelope)
}
