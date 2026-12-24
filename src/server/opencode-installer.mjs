import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { extractArchive } from "./archive.mjs"
import { ensureDir, existsSync, readTextIfExists, removeIfExists } from "./fsutil.mjs"
import { downloadFile, fetchJson, fetchText } from "./http-client.mjs"
import { compareVersions, extractOpencodeVersion } from "../shared/versions.mjs"
import { redactText } from "../shared/redact.mjs"

const UA = { "user-agent": "opencode-studio" }

export function isTermux(env = process.env) {
  return Boolean(env.PREFIX && /com\.termux/i.test(env.PREFIX)) || Boolean(env.TERMUX_VERSION)
}

export function platformTarget(platform = process.platform, arch = process.arch, env = process.env) {
  if (isTermux(env) && platform === "linux" && arch === "arm64") return { kind: "termux", platform: "android", arch: "aarch64" }
  if (platform === "linux") {
    if (arch === "arm64") return { kind: "official", platform, arch: "arm64", suffix: "tar.gz" }
    if (arch === "x64") {
      let musl = false
      try {
        const report = process.report?.getReport?.()
        musl = !report?.header?.glibcVersionRuntime
      } catch { /* assume glibc */ }
      return { kind: "official", platform, arch: musl ? "x64-musl" : "x64", suffix: "tar.gz" }
    }
    return null
  }
  if (platform === "darwin") {
    if (arch === "arm64") return { kind: "official", platform, arch: "arm64", suffix: "zip" }
    if (arch === "x64") return { kind: "official", platform, arch: "x64", suffix: "zip" }
    return null
  }
  if (platform === "win32") {
    if (arch === "x64") return { kind: "official", platform, arch: "x64", suffix: "zip" }
    if (arch === "arm64") return { kind: "official", platform, arch: "arm64", suffix: "zip" }
    return null
  }
  return null
}

export function officialAssetName(target, version) {
  if (target.platform === "linux") return "opencode-linux-" + target.arch + ".tar.gz"
  if (target.platform === "darwin") return "opencode-darwin-" + target.arch + ".zip"
  if (target.platform === "win32") return "opencode-windows-" + target.arch + ".zip"
  return null
}

export async function latestRelease(repository, options = {}) {
  const data = await fetchJson("https://api.github.com/repos/" + repository + "/releases/latest", {
    timeoutMs: options.timeoutMs ?? 15000,
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...UA },
  })
  const tag = String(data.tag_name || "").replace(/^v/, "")
  return {
    version: tag,
    tag: data.tag_name || ("v" + tag),
    assets: (data.assets || []).map((asset) => ({ name: asset.name, url: asset.browser_download_url, size: asset.size })),
    publishedAt: data.published_at || null,
  }
}

export async function resolveEngineRelease(settings, target = platformTarget(), options = {}) {
  if (!target) throw new Error("This platform is not supported by the managed OpenCode downloader")
  const repository = settings?.updates?.repository || "anomalyco/opencode"
  const termuxRepository = settings?.updates?.termuxRepository || "cfyz1297/opencode-termux"
  if (target.kind === "termux") {
    const release = await latestRelease(termuxRepository, options)
    const assetName = "opencode-termux-v" + release.version + "-android-aarch64.zip"
    const asset = release.assets.find((item) => item.name === assetName) || release.assets.find((item) => item.name.endsWith(".zip"))
    if (!asset) throw new Error("No Termux asset in release " + release.tag)
    return { ...release, asset, checksumAsset: release.assets.find((item) => item.name === asset.name + ".sha256") || null, target, repository: termuxRepository }
  }
  const release = await latestRelease(repository, options)
  const assetName = officialAssetName(target, release.version)
  const asset = release.assets.find((item) => item.name === assetName)
  if (!asset) throw new Error("No release asset " + assetName + " in " + release.tag)
  const sums = release.assets.find((item) => item.name === "SHA256SUMS")
  return { ...release, asset, checksumAsset: sums || null, target, repository }
}

export async function expectedChecksum(release) {
  if (!release.checksumAsset) throw new Error("Release has no checksum asset")
  const text = await fetchText(release.checksumAsset.url, { headers: UA })
  if (release.checksumAsset.name.endsWith(".sha256")) {
    const match = /([a-f0-9]{64})/i.exec(text)
    if (!match) throw new Error("Checksum file is malformed")
    return match[1].toLowerCase()
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim())
    if (match && match[2].trim() === release.asset.name) return match[1].toLowerCase()
  }
  throw new Error("No checksum entry for " + release.asset.name)
}

export function sha256File(file) {
  const hash = crypto.createHash("sha256")
  const fd = fs.openSync(file, "r")
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    let read
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read))
  } finally { fs.closeSync(fd) }
  return hash.digest("hex")
}

export function findBinary(root, names = ["opencode", "opencode.exe"]) {
  const queue = [root]
  let visited = 0
  while (queue.length) {
    const dir = queue.shift()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      visited += 1
      if (visited > 5000) return null
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) queue.push(full)
      else if (entry.isFile() && names.includes(entry.name)) return full
    }
  }
  return null
}

export function runVersion(binary) {
  try {
    const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 8000, windowsHide: true })
    if (result.error) return { ok: false, error: result.error.message }
    const output = (result.stdout || "") + "\n" + (result.stderr || "")
    const version = extractOpencodeVersion(output)
    if (!version) return { ok: false, error: "Could not read version", output: redactText(output.trim()).slice(0, 200) }
    return { ok: true, version }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

export function resolveBinary(paths, settings, env = process.env) {
  const candidates = []
  const configured = String(settings?.engine?.path || "").trim()
  if (configured) candidates.push({ path: configured, source: "configured" })
  if (env.OPENCODE_BIN) candidates.push({ path: env.OPENCODE_BIN, source: "env" })
  if (env.OPENCODE_STUDIO_BUNDLED_OPENCODE) candidates.push({ path: env.OPENCODE_STUDIO_BUNDLED_OPENCODE, source: "bundled" })
  const binaryName = process.platform === "win32" ? "opencode.exe" : "opencode"
  candidates.push({ path: path.join(paths.engineBinDir, binaryName), source: "managed" })
  // A binary shipped inside a release archive next to the app (self-contained bundle).
  candidates.push({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "runtime", "opencode", binaryName), source: "bundled" })
  if (env.PREFIX) candidates.push({ path: path.join(env.PREFIX, "bin", binaryName), source: "termux" })
  const home = os.homedir()
  candidates.push({ path: path.join(home, ".opencode", "bin", binaryName), source: "opencode-installer" })
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (dir) candidates.push({ path: path.join(dir, binaryName), source: "path" })
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue
    seen.add(candidate.path)
    if (!existsSync(candidate.path)) continue
    try { if (!fs.statSync(candidate.path).isFile()) continue } catch { continue }
    const checked = runVersion(candidate.path)
    if (checked.ok) return { ...candidate, version: checked.version }
  }
  return null
}

export async function installEngine({ paths, settings, logger, target = platformTarget(), onProgress = () => {}, version = null }) {
  ensureDir(paths.engineDownloads, 0o700)
  ensureDir(paths.engineBinDir, 0o700)
  const release = await resolveEngineRelease(settings, target)
  if (version && compareVersions(version, release.version) !== 0) {
    // Explicit version install is only used by tests; latest resolves through the API.
    throw new Error("Requested version " + version + " does not match latest " + release.version)
  }
  const expected = await expectedChecksum(release)
  const archivePath = path.join(paths.engineDownloads, release.asset.name)
  onProgress({ phase: "download", percent: 0, received: 0, total: release.asset.size || 0 })
  const downloaded = await downloadFile(release.asset.url, archivePath, {
    maxBytes: Math.max(release.asset.size * 2, 300 * 1024 * 1024),
    timeoutMs: 60_000,
    onProgress: (progress) => onProgress({ phase: "download", ...progress }),
  })
  onProgress({ phase: "verify" })
  if (downloaded.sha256 !== expected) {
    removeIfExists(archivePath)
    throw new Error("Checksum mismatch for " + release.asset.name)
  }
  onProgress({ phase: "extract" })
  const tempDir = path.join(paths.engineDownloads, "extract-" + crypto.randomBytes(4).toString("hex"))
  removeIfExists(tempDir)
  ensureDir(tempDir, 0o700)
  try {
    const archive = fs.readFileSync(archivePath)
    extractArchive(archive, release.asset.name, tempDir)
    const binary = findBinary(tempDir)
    if (!binary) throw new Error("Archive does not contain an opencode binary")
    const destination = path.join(paths.engineBinDir, process.platform === "win32" ? "opencode.exe" : "opencode")
    const next = destination + ".new"
    fs.copyFileSync(binary, next)
    fs.chmodSync(next, 0o755)
    const checked = runVersion(next)
    if (!checked.ok) throw new Error("Downloaded binary failed to start: " + checked.error)
    onProgress({ phase: "install", version: checked.version })
    if (process.platform === "win32") removeIfExists(destination)
    fs.renameSync(next, destination)
    logger?.info("installed OpenCode " + checked.version + " from " + release.repository)
    return { path: destination, version: checked.version, asset: release.asset.name }
  } finally {
    removeIfExists(tempDir)
    removeIfExists(archivePath)
  }
}

export async function checkEngineUpdate(paths, settings, currentVersion, target = platformTarget()) {
  const release = await resolveEngineRelease(settings, target)
  return {
    current: currentVersion || null,
    latest: release.version,
    updateAvailable: !currentVersion || compareVersions(release.version, currentVersion) > 0,
    asset: release.asset.name,
    size: release.asset.size,
    publishedAt: release.publishedAt,
    target,
  }
}

export function bundledEnginePath(paths) {
  const name = process.platform === "win32" ? "opencode.exe" : "opencode"
  return path.join(paths.engineBinDir, name)
}

export function safeRemoveDownloads(paths) {
  removeIfExists(paths.engineDownloads)
}

// Keeps unused imports referenced for tests that inspect helper availability.
export const _internal = { readTextIfExists }
