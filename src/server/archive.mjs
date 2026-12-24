import zlib from "node:zlib"
import path from "node:path"
import { ensureDir } from "./fsutil.mjs"

const DEFAULT_LIMITS = { maxEntries: 2000, maxBytes: 2 * 1024 * 1024 * 1024 }

function safeName(name) {
  const normalized = String(name).replace(/\\/g, "/").replace(/^\.\//, "")
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null
  const segments = normalized.split("/")
  if (segments.some((segment) => segment === ".." || segment === "")) return null
  return segments.join("/")
}

function ensureParent(dir) {
  ensureDir(dir, 0o700)
}

function writeEntry(destRoot, relName, data, mode) {
  const safe = safeName(relName)
  if (!safe) throw new Error("Archive entry escapes the destination directory")
  const target = path.join(destRoot, ...safe.split("/"))
  ensureParent(path.dirname(target))
  const fs = requireFs()
  fs.writeFileSync(target, data, { mode: (mode & 0o777) || 0o600 })
  try { fs.chmodSync(target, (mode & 0o777) || 0o600) } catch { /* ignore */ }
  return target
}

let fsModule
function requireFs() {
  if (!fsModule) fsModule = fs // eslint-disable-line no-func-assign
  return fsModule
}
import fs from "node:fs"

export function extractTar(buffer, dest, limits = {}) {
  const max = { ...DEFAULT_LIMITS, ...limits }
  ensureDir(dest, 0o700)
  let offset = 0
  let entries = 0
  let total = 0
  let longName = null
  let paxPath = null
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    offset += 512
    if (header.every((byte) => byte === 0)) break
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "")
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "")
    const modeText = header.subarray(100, 108).toString("utf8").replace(/\0.*$/, "").trim()
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim()
    const type = String.fromCharCode(header[156] || 48)
    const size = sizeText ? parseInt(sizeText, 8) : 0
    if (!Number.isFinite(size) || size < 0) throw new Error("Invalid tar entry size")
    if (offset + size > buffer.length) throw new Error("Truncated tar archive")
    const data = buffer.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (type === "L") { longName = data.toString("utf8").replace(/\0.*$/, ""); continue }
    if (type === "x" || type === "g") {
      const text = data.toString("utf8")
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text)
      if (match) paxPath = match[1]
      continue
    }
    const name = paxPath || longName || (prefix ? prefix + "/" + rawName : rawName)
    paxPath = null
    longName = null
    entries += 1
    if (entries > max.maxEntries) throw new Error("Archive has too many entries")
    if (type === "5") {
      const safe = safeName(name.replace(/\/+$/, ""))
      if (safe) ensureDir(path.join(dest, ...safe.split("/")), 0o700)
      continue
    }
    if (type !== "0" && type !== "\0") continue // skip links, devices, PAX metadata
    total += size
    if (total > max.maxBytes) throw new Error("Archive is too large")
    writeEntry(dest, name, data, modeText ? parseInt(modeText, 8) : 0o644)
  }
  return { entries, bytes: total }
}

export function extractTarGz(buffer, dest, limits = {}) {
  return extractTar(zlib.gunzipSync(buffer), dest, limits)
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export function extractZip(buffer, dest, limits = {}) {
  const max = { ...DEFAULT_LIMITS, ...limits }
  ensureDir(dest, 0o700)
  const minEocd = Math.max(0, buffer.length - 65557)
  let eocd = -1
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd === -1) throw new Error("Not a zip archive")
  const count = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || centralOffset === 0xffffffff) throw new Error("ZIP64 archives are not supported")
  if (centralOffset + centralSize > buffer.length) throw new Error("Truncated zip archive")
  let offset = centralOffset
  let entries = 0
  let total = 0
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid zip central directory")
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const crc = buffer.readUInt32LE(offset + 16)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const externalAttrs = buffer.readUInt32LE(offset + 38)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const nameBuffer = buffer.subarray(offset + 46, offset + 46 + nameLength)
    const name = nameBuffer.toString(flags & 0x800 ? "utf8" : "latin1")
    offset += 46 + nameLength + extraLength + commentLength
    if (flags & 0x1) throw new Error("Encrypted zip entries are not supported")
    if (name.endsWith("/")) {
      const safe = safeName(name.slice(0, -1))
      if (safe) ensureDir(path.join(dest, ...safe.split("/")), 0o700)
      continue
    }
    entries += 1
    if (entries > max.maxEntries) throw new Error("Archive has too many entries")
    if (uncompressedSize > max.maxBytes || total + uncompressedSize > max.maxBytes) throw new Error("Archive is too large")
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("Invalid zip local header")
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new Error("Truncated zip entry")
    const compressed = buffer.subarray(dataStart, dataEnd)
    let data
    if (method === 0) data = compressed
      else if (method === 8) data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompressedSize) })
    else throw new Error("Unsupported zip compression method: " + method)
    if (data.length !== uncompressedSize) throw new Error("Zip entry size mismatch")
    if (crc32(data) !== crc) throw new Error("Zip entry checksum mismatch")
    total += data.length
    const mode = (externalAttrs >>> 16) || 0o644
    writeEntry(dest, name, data, mode)
  }
  return { entries, bytes: total }
}

export function extractArchive(buffer, archiveName, dest, limits = {}) {
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) return extractZip(buffer, dest, limits)
  if (archiveName.endsWith(".zip")) return extractZip(buffer, dest, limits)
  return extractTarGz(buffer, dest, limits)
}

function tarHeader(name, size, mode, mtime, type) {
  const header = Buffer.alloc(512, 0)
  let base = name
  let prefix = ""
  if (Buffer.byteLength(name, "utf8") > 100) {
    const parts = name.split("/")
    while (parts.length > 1) {
      parts.shift()
      base = parts.join("/")
      if (Buffer.byteLength(base, "utf8") <= 100) { prefix = name.slice(0, name.length - base.length - 1); break }
    }
  }
  header.write(base, 0, Math.min(Buffer.byteLength(base, "utf8"), 100), "utf8")
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii")
  header.write("0000000\0", 108, "ascii")
  header.write("0000000\0", 116, "ascii")
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii")
  header.write(mtime.toString(8).padStart(11, "0") + "\0", 136, "ascii")
  header.fill(32, 148, 156)
  header.write(type, 156, 1, "ascii")
  header.write("ustar\0", 257, "ascii")
  header.write("00", 263, "ascii")
  if (prefix) header.write(prefix, 345, Math.min(Buffer.byteLength(prefix, "utf8"), 155), "utf8")
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii")
  return header
}

// files: [{ name, data, mode? }] with relative forward-slash names. Returns a .tar.gz buffer.
export function createTarGz(files, options = {}) {
  const parts = []
  const mtime = Math.floor((options.mtime || Date.now()) / 1000)
  for (const file of files) {
    const name = safeName(file.name)
    if (!name) throw new Error("Invalid archive entry name")
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? "")
    const mode = (file.mode ?? 0o644) & 0o777
    parts.push(tarHeader(name, data.length, mode, mtime, "0"))
    parts.push(data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) parts.push(Buffer.alloc(pad, 0))
  }
  parts.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(parts), { level: 6 })
}

// files: [{ name, data, mode? }]. Returns a standard .zip buffer (deflate).
export function createZip(files, options = {}) {
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = safeName(file.name)
    if (!name) throw new Error("Invalid archive entry name")
    const nameBytes = Buffer.from(name, "utf8")
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? "")
    const compressed = data.length > 0 && options.store !== true ? zlib.deflateRawSync(data, { level: 6 }) : data
    const method = compressed.length < data.length ? 8 : 0
    const stored = method === 8 ? compressed : data
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    chunks.push(local, nameBytes, stored)
    const mode = (file.mode ?? 0o644) & 0xffff
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(0x031e, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(0x800, 8)
    dir.writeUInt16LE(method, 10)
    dir.writeUInt32LE(crc, 16)
    dir.writeUInt32LE(stored.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(nameBytes.length, 28)
    dir.writeUInt32LE((mode << 16) >>> 0, 38)
    dir.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([dir, nameBytes]))
    offset += local.length + nameBytes.length + stored.length
  }
  const centralBuffer = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralBuffer, eocd])
}
