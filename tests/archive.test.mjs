import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import crypto from "node:crypto"
import { crc32, createTarGz, createZip, extractArchive, extractTar, extractTarGz, extractZip } from "../src/server/archive.mjs"

function tarHeader(name, size, type = "0", mode = 0o644) {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(name.length, 100), "utf8")
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii")
  header.write("0000000\0", 108, "ascii")
  header.write("0000000\0", 116, "ascii")
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii")
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, "ascii")
  header.fill(32, 148, 156)
  header.write(type, 156, 1, "ascii")
  header.write("ustar\0", 257, "ascii")
  header.write("00", 263, "ascii")
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii")
  const data = Buffer.alloc(Math.ceil(size / 512) * 512, 0)
  return { header, data }
}

function makeTar(entries) {
  const parts = []
  for (const entry of entries) {
    const { header, data } = tarHeader(entry.name, Buffer.byteLength(entry.content), entry.type || "0", entry.mode)
    data.write(entry.content)
    parts.push(header, data)
  }
  parts.push(Buffer.alloc(1024, 0))
  return Buffer.concat(parts)
}

function makeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8")
    const data = Buffer.from(entry.content, "utf8")
    const compressed = entry.method === 0 ? data : zlib.deflateRawSync(data)
    const method = entry.method === 0 ? 0 : 8
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, compressed)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(0x800, 8)
    dir.writeUInt16LE(method, 10)
    dir.writeUInt32LE(crc32(data), 16)
    dir.writeUInt32LE(compressed.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(name.length, 28)
    dir.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([dir, name]))
    offset += local.length + name.length + compressed.length
  }
  const centralBuffer = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralBuffer, eocd])
}

test("tar and tar.gz extraction writes files and rejects path traversal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-archive-"))
  const tar = makeTar([{ name: "bin/opencode", content: "hello", mode: 0o755 }, { name: "docs/readme.txt", content: "read" }])
  const result = extractTar(tar, path.join(dir, "out"))
  assert.equal(result.entries, 2)
  assert.equal(fs.readFileSync(path.join(dir, "out/bin/opencode"), "utf8"), "hello")
  assert.equal(fs.statSync(path.join(dir, "out/bin/opencode")).mode & 0o111, 0o111)
  extractTarGz(zlib.gzipSync(tar), path.join(dir, "gz"))
  assert.equal(fs.readFileSync(path.join(dir, "gz/docs/readme.txt"), "utf8"), "read")
  const evil = makeTar([{ name: "../escape.txt", content: "no" }])
  assert.throws(() => extractTar(evil, path.join(dir, "evil")), /escapes/)
  const absolute = makeTar([{ name: "/etc/passwd", content: "no" }])
  assert.throws(() => extractTar(absolute, path.join(dir, "abs")), /escapes/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("zip extraction supports stored and deflated entries and validates checksums", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-zip-"))
  const zip = makeZip([{ name: "dir/a.txt", content: "stored", method: 0 }, { name: "dir/b.txt", content: "deflated content", method: 8 }])
  const result = extractZip(zip, path.join(dir, "out"))
  assert.equal(result.entries, 2)
  assert.equal(fs.readFileSync(path.join(dir, "out/dir/a.txt"), "utf8"), "stored")
  assert.equal(fs.readFileSync(path.join(dir, "out/dir/b.txt"), "utf8"), "deflated content")
  const bad = Buffer.from(zip)
  // corrupt the first file's CRC in the central directory
  const centralStart = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  bad.writeUInt32LE(123, centralStart + 16)
  assert.throws(() => extractZip(bad, path.join(dir, "bad")), /checksum/)
  const evil = makeZip([{ name: "../evil.txt", content: "no", method: 0 }])
  assert.throws(() => extractZip(evil, path.join(dir, "evil")), /escapes/)
  assert.throws(() => extractArchive(Buffer.from("not an archive"), "x.tar.gz", path.join(dir, "x")))
  fs.rmSync(dir, { recursive: true, force: true })
})

test("archive builders round-trip files and modes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-archive-create-"))
  const files = [
    { name: "bundle/run.sh", data: "#!/bin/sh\necho ok\n", mode: 0o755 },
    { name: "bundle/" + "deep/".repeat(20) + "readme.txt", data: "long path", mode: 0o644 },
    { name: "bundle/empty.txt", data: "" },
  ]
  const tar = createTarGz(files)
  const tarResult = extractTarGz(tar, path.join(dir, "tar"))
  assert.equal(tarResult.entries, 3)
  assert.equal(fs.readFileSync(path.join(dir, "tar/bundle/run.sh"), "utf8"), files[0].data)
  assert.equal(fs.statSync(path.join(dir, "tar/bundle/run.sh")).mode & 0o111, 0o111)
  assert.equal(fs.readFileSync(path.join(dir, "tar", files[1].name), "utf8"), "long path")
  const zip = createZip(files)
  const zipResult = extractZip(zip, path.join(dir, "zip"))
  assert.equal(zipResult.entries, 3)
  assert.equal(fs.readFileSync(path.join(dir, "zip/bundle/run.sh"), "utf8"), files[0].data)
  assert.equal(fs.statSync(path.join(dir, "zip/bundle/run.sh")).mode & 0o111, 0o111)
  assert.equal(fs.readFileSync(path.join(dir, "zip/bundle/empty.txt"), "utf8"), "")
  assert.throws(() => createTarGz([{ name: "../evil", data: "x" }]), /Invalid archive entry/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("archive extraction handles directories, pax headers and rejects unsafe archives", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-archive-branch-"))
  try {
    const tar = makeTar([
      { name: "emptydir/", content: "", type: "5" },
      { name: "pax", content: "12 path=pax/dir/pax.txt\n", type: "x" },
      { name: "ignored-name.txt", content: "pax payload", type: "0" },
      { name: "./", content: "", type: "5" },
      { name: "ignored-link", content: "", type: "2" },
    ])
    const out = path.join(dir, "tar-out")
    extractTar(tar, out)
    assert.equal(fs.readFileSync(path.join(out, "pax/dir/pax.txt"), "utf8"), "pax payload")
    assert.equal(fs.statSync(path.join(out, "emptydir")).isDirectory(), true)
    assert.throws(() => extractTar(tar, path.join(dir, "tar-limit"), { maxEntries: 1 }), /too many entries/)
    assert.throws(() => extractTar(tar, path.join(dir, "tar-bytes"), { maxBytes: 2 }), /too large/)
    assert.throws(() => extractArchive(Buffer.from("x"), "bad.rar", path.join(dir, "bad")))
    const badSize = Buffer.from(tar)
    badSize.fill(0x5a, 124, 136)
    assert.throws(() => extractTar(badSize, path.join(dir, "bad-size")), /Invalid tar entry size/)
    const truncated = makeTar([{ name: "truncated.txt", content: "abcdef" }])
    assert.throws(() => extractTar(truncated.subarray(0, 514), path.join(dir, "truncated")), /Truncated tar archive/)
    const zip = makeZip([{ name: "zdir/", content: "" }, { name: "zdir/a.txt", content: "a" }])
    extractZip(zip, path.join(dir, "zip-out"))
    assert.equal(fs.readFileSync(path.join(dir, "zip-out/zdir/a.txt"), "utf8"), "a")
    assert.throws(() => extractZip(zip, path.join(dir, "zip-limit"), { maxEntries: 0 }), /too many entries/)
    assert.throws(() => extractZip(zip, path.join(dir, "zip-bytes"), { maxBytes: 0 }), /too large/)
    const unsupported = Buffer.from(makeZip([{ name: "a.txt", content: "a" }]))
    const local = unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const central = unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    unsupported.writeUInt16LE(9, local + 8)
    unsupported.writeUInt16LE(9, central + 10)
    assert.throws(() => extractZip(unsupported, path.join(dir, "zip-method")), /Unsupported zip compression method/)
    const encrypted = Buffer.from(makeZip([{ name: "a.txt", content: "a" }]))
    const encCentral = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    encrypted.writeUInt16LE(1, encCentral + 8)
    assert.throws(() => extractZip(encrypted, path.join(dir, "zip-encrypted")), /Encrypted zip entries/)
    const simpleZip = makeZip([{ name: "a.txt", content: "a" }])
    const eocdSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06])
    const eocdOffset = simpleZip.lastIndexOf(eocdSignature)
    const zip64 = Buffer.from(simpleZip)
    zip64.writeUInt16LE(0xffff, eocdOffset + 10)
    assert.throws(() => extractZip(zip64, path.join(dir, "zip64")), /ZIP64/)
    const truncatedZip = Buffer.from(simpleZip)
    truncatedZip.writeUInt32LE(0xffff, eocdOffset + 16)
    assert.throws(() => extractZip(truncatedZip, path.join(dir, "truncated-zip")), /Truncated zip archive/)
    const badCentral = Buffer.from(simpleZip)
    const centralOffset = badCentral.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    badCentral[centralOffset] = 0
    assert.throws(() => extractZip(badCentral, path.join(dir, "bad-central")), /Invalid zip central directory/)
    const sizeMismatch = Buffer.from(simpleZip)
    sizeMismatch.writeUInt32LE(2, centralOffset + 24)
    assert.throws(() => extractZip(sizeMismatch, path.join(dir, "size-mismatch")), /size mismatch/)
    const localOffset = simpleZip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const badLocal = Buffer.from(simpleZip)
    badLocal.writeUInt32LE(0, localOffset)
    assert.throws(() => extractZip(badLocal, path.join(dir, "bad-local")), /Invalid zip local header/)
    const truncatedEntry = Buffer.from(simpleZip)
    truncatedEntry.writeUInt32LE(9999, centralOffset + 20)
    assert.throws(() => extractZip(truncatedEntry, path.join(dir, "truncated-entry")), /Truncated zip entry/)
    assert.throws(() => createZip([{ name: "../evil", data: "x" }]), /Invalid archive entry/)
    const longName = "deep/" + "nested/".repeat(15) + "long-file-" + "x".repeat(80) + ".txt"
    const longArchive = createTarGz([{ name: longName, data: "long", mode: 0o600 }])
    extractTarGz(longArchive, path.join(dir, "long-out"))
    assert.equal(fs.readFileSync(path.join(dir, "long-out", longName), "utf8"), "long")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("archive builders handle buffer, empty and incompressible entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-archive-edge-"))
  try {
    assert.throws(() => extractZip(Buffer.from("not a zip archive"), path.join(dir, "badzip")), /Not a zip archive/)
    const incompressible = crypto.randomBytes(4096)
    const tar = createTarGz([
      { name: "buf.bin", data: Buffer.from("buffer-data"), mode: 0 },
      { name: "empty.txt" },
      { name: "random.bin", data: incompressible, mode: 0o600 },
    ])
    extractTarGz(tar, path.join(dir, "tar"))
    const originalChmod = fs.chmodSync
    fs.chmodSync = () => { throw new Error("chmod unsupported") }
    try {
      extractTarGz(tar, path.join(dir, "tar-nochmod"))
    } finally {
      fs.chmodSync = originalChmod
    }
    assert.equal(fs.readFileSync(path.join(dir, "tar-nochmod/buf.bin"), "utf8"), "buffer-data")
    assert.equal(fs.readFileSync(path.join(dir, "tar/buf.bin"), "utf8"), "buffer-data")
    assert.equal(fs.readFileSync(path.join(dir, "tar/empty.txt"), "utf8"), "")
    assert.deepEqual(fs.readFileSync(path.join(dir, "tar/random.bin")), incompressible)
    const zip = createZip([
      { name: "buf.bin", data: Buffer.from("buffer-data"), mode: 0 },
      { name: "empty.txt" },
      { name: "random.bin", data: incompressible, mode: 0o600 },
      { name: "compressible.txt", data: "abc".repeat(10000), mode: 0o600 },
    ])
    extractZip(zip, path.join(dir, "zip"))
    assert.equal(fs.readFileSync(path.join(dir, "zip/buf.bin"), "utf8"), "buffer-data")
    assert.equal(fs.readFileSync(path.join(dir, "zip/empty.txt"), "utf8"), "")
    assert.deepEqual(fs.readFileSync(path.join(dir, "zip/random.bin")), incompressible)
    assert.equal(fs.readFileSync(path.join(dir, "zip/compressible.txt"), "utf8"), "abc".repeat(10000))
    extractArchive(zip, "renamed.tar.gz", path.join(dir, "magic"))
    assert.equal(fs.readFileSync(path.join(dir, "magic/buf.bin"), "utf8"), "buffer-data")
    const storedZip = createZip([{ name: "stored.txt", data: "stored data" }], { store: true })
    extractZip(storedZip, path.join(dir, "stored"))
    assert.equal(fs.readFileSync(path.join(dir, "stored", "stored.txt"), "utf8"), "stored data")
    extractArchive(storedZip, "stored.zip", path.join(dir, "stored-archive"))
    assert.equal(fs.readFileSync(path.join(dir, "stored-archive", "stored.txt"), "utf8"), "stored data")
    assert.throws(() => extractArchive(Buffer.from("not-a-zip"), "broken.zip", path.join(dir, "broken-zip")))
    assert.throws(() => createTarGz([{ name: "../bad", data: "x" }]), /Invalid archive entry name/)
    assert.throws(() => createZip([{ name: "../bad", data: "x" }]), /Invalid archive entry name/)
    const header = (name, size, type, mode) => {
      const block = Buffer.alloc(512)
      block.write(name, 0, 100)
      block.write(mode, 100, 8)
      block.write("0000000\0", 108, 8)
      block.write("0000000\0", 116, 8)
      if (size !== null) block.write(size.toString(8).padStart(11, "0") + "\0", 124, 12)
      block.write("00000000000\0", 136, 12)
      block.write("        ", 148, 8)
      block[156] = type
      block.write("ustar\0", 257)
      return block
    }
    const longName = "dir/" + "x".repeat(120)
    const longData = Buffer.from(longName)
    const normalHeader = header("file.zip", 3, 48, "0000644")
    const padded = (buffer) => Buffer.concat([buffer, Buffer.alloc(Math.ceil(buffer.length / 512) * 512 - buffer.length)])
    const zeroHeader = header("empty.txt", null, 0, "")
    const skipHeader = header("link", 0, 50, "0000644")
    const longHeader = header("././@LongLink", longData.length, 76, "0000644")
    const tarBytes = Buffer.concat([
      zeroHeader,
      skipHeader,
      longHeader,
      padded(longData),
      normalHeader,
      Buffer.from("zip"),
      Buffer.alloc(1024),
    ])
    extractTarGz(zlib.gzipSync(tarBytes), path.join(dir, "custom-tar"))
    assert.equal(fs.existsSync(path.join(dir, "custom-tar", "empty.txt")), true)
    assert.equal(fs.existsSync(path.join(dir, "custom-tar", longName)), true)
    const freeZip = createZip([{ name: "free.txt", data: "free" }])
    const central = freeZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    const noModeZip = Buffer.from(freeZip)
    noModeZip.writeUInt32LE(0, central + 38)
    extractZip(noModeZip, path.join(dir, "nomode"))
    assert.equal(fs.readFileSync(path.join(dir, "nomode", "free.txt"), "utf8"), "free")
    const unsupportedZip = Buffer.from(freeZip)
    unsupportedZip.writeUInt16LE(99, central + 10)
    assert.throws(() => extractZip(unsupportedZip, path.join(dir, "unsupported")), /Unsupported zip compression/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
