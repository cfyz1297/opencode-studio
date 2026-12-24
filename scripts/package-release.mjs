#!/usr/bin/env node
// Builds a self-contained OpenCode Studio release: web bundle + Node host + optional Node runtime and OpenCode binary.
// Usage:
//   node scripts/package-release.mjs [--out release] [--with-node] [--with-opencode[=path]] [--zip] [--skip-build]
// Artifacts are written as .tar.gz (and optionally .zip) with a SHA256SUMS file.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createTarGz, createZip } from "../src/server/archive.mjs"
import { ensureDir, writeJsonAtomic } from "../src/server/fsutil.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))

function parseArgs(argv) {
  const opts = { out: "release", withNode: false, withOpencode: false, opencodePath: null, zip: false, skipBuild: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--out" || arg === "-o") opts.out = argv[++i]
    else if (arg.startsWith("--out=")) opts.out = arg.slice(6)
    else if (arg === "--with-node") opts.withNode = true
    else if (arg === "--with-opencode") { opts.withOpencode = true; if (argv[i + 1] && !argv[i + 1].startsWith("--")) opts.opencodePath = argv[++i] }
    else if (arg.startsWith("--with-opencode=")) { opts.withOpencode = true; opts.opencodePath = arg.slice("--with-opencode=".length) }
    else if (arg === "--zip") opts.zip = true
    else if (arg === "--skip-build") opts.skipBuild = true
    else if (arg === "--help" || arg === "-h") { process.stdout.write("Usage: node scripts/package-release.mjs [--out dir] [--with-node] [--with-opencode[=path]] [--zip] [--skip-build]\n"); process.exit(0) }
    else throw new Error("Unknown option: " + arg)
  }
  return opts
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(cmd + " exited with " + result.status)
}

function copyTree(from, to, filter) {
  const stat = fs.statSync(from)
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true })
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (filter && !filter(entry.name, from)) continue
      copyTree(path.join(from, entry.name), path.join(to, entry.name), filter)
    }
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    fs.chmodSync(to, stat.mode & 0o777)
  }
}

function walkFiles(rootDir, basePrefix = "") {
  const files = []
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(rootDir, entry.name)
    const rel = basePrefix ? basePrefix + "/" + entry.name : entry.name
    if (entry.isDirectory()) files.push(...walkFiles(full, rel))
    else {
      const stat = fs.statSync(full)
      files.push({ name: rel, data: fs.readFileSync(full), mode: stat.mode & 0o777 })
    }
  }
  return files
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex")
}

function launcherScript() {
  return `#!/bin/sh
# OpenCode Studio launcher: prefers the bundled Node runtime, falls back to node on PATH.
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -x "$DIR/runtime/node/bin/node" ]; then
  NODE="$DIR/runtime/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE=node
else
  echo "OpenCode Studio needs Node.js 22+ (bundle it with --with-node or install Node)" >&2
  exit 1
fi
exec "$NODE" "$DIR/bin/opencode-studio.mjs" "$@"
`
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.skipBuild) run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"])

  const platform = process.platform === "win32" ? "windows" : process.platform
  const arch = process.arch
  const edition = opts.withOpencode ? (opts.withNode ? "full" : "engine") : (opts.withNode ? "node" : "host")
  const name = "opencode-studio-" + pkg.version + "-" + platform + "-" + arch + "-" + edition
  const outDir = path.resolve(ROOT, opts.out)
  const stagingRoot = path.join(outDir, ".staging")
  const staging = path.join(stagingRoot, name)
  fs.rmSync(staging, { recursive: true, force: true })
  ensureDir(staging, 0o755)

  for (const required of ["dist/index.html", "bin/opencode-studio.mjs", "package.json"]) {
    if (!fs.existsSync(path.join(ROOT, required))) throw new Error("Missing build input: " + required + " (run npm run build first)")
  }
  copyTree(path.join(ROOT, "dist"), path.join(staging, "dist"))
  copyTree(path.join(ROOT, "src/server"), path.join(staging, "src/server"))
  copyTree(path.join(ROOT, "src/shared"), path.join(staging, "src/shared"))
  copyTree(path.join(ROOT, "bin"), path.join(staging, "bin"))
  for (const file of ["package.json", "README.md", "README.ru.md", "LICENSE", "SECURITY.md", "THIRD_PARTY_NOTICES.md"]) {
    if (fs.existsSync(path.join(ROOT, file))) copyTree(path.join(ROOT, file), path.join(staging, file))
  }
  if (fs.existsSync(path.join(ROOT, "docs"))) {
    for (const file of ["architecture.md", "v1-compatibility.md", "security-audit.md"]) {
      if (fs.existsSync(path.join(ROOT, "docs", file))) copyTree(path.join(ROOT, "docs", file), path.join(staging, "docs", file))
    }
    if (fs.existsSync(path.join(ROOT, "docs", "screenshots"))) copyTree(path.join(ROOT, "docs", "screenshots"), path.join(staging, "docs", "screenshots"))
  }
  fs.writeFileSync(path.join(staging, "opencode-studio"), launcherScript(), { mode: 0o755 })
  fs.chmodSync(path.join(staging, "opencode-studio"), 0o755)
  fs.writeFileSync(path.join(staging, "opencode-studio.cmd"), "@echo off\r\nsetlocal\r\nset DIR=%~dp0\r\nif exist \"%DIR%runtime\\node\\bin\\node.exe\" (\r\n  \"%DIR%runtime\\node\\bin\\node.exe\" \"%DIR%bin\\opencode-studio.mjs\" %*\r\n) else (\r\n  node \"%DIR%bin\\opencode-studio.mjs\" %*\r\n)\r\n")

  let nodeVersion = null
  if (opts.withNode) {
    const nodeSource = process.execPath
    const dest = path.join(staging, "runtime", "node", "bin", platform === "win32" ? "node.exe" : "node")
    ensureDir(path.dirname(dest), 0o755)
    fs.copyFileSync(nodeSource, dest)
    fs.chmodSync(dest, 0o755)
    nodeVersion = process.version
  }

  let opencodeVersion = null
  if (opts.withOpencode) {
    let source = opts.opencodePath
    if (!source) {
      const candidate = path.join(ROOT, "runtime", "opencode", platform === "win32" ? "opencode.exe" : "opencode")
      if (fs.existsSync(candidate)) source = candidate
      else {
        // Download the latest verified release through the app's own installer into a scratch home.
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "studio-package-engine-"))
        try {
          run(process.execPath, [path.join(ROOT, "bin", "opencode-studio.mjs"), "install", "--home", home])
          const installedDir = path.join(home, "engine", "bin")
          const entries = fs.readdirSync(installedDir).filter((entry) => entry === "opencode" || entry === "opencode.exe")
          if (entries.length === 0) throw new Error("Installer did not leave an engine binary in " + installedDir)
          source = path.join(installedDir, entries[0])
          const info = spawnSync(source, ["--version"], { encoding: "utf8", timeout: 15000 })
          const match = String(info.stdout || info.stderr || "").match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
          if (match) opencodeVersion = match[1]
          const dest = path.join(staging, "runtime", "opencode", platform === "win32" ? "opencode.exe" : "opencode")
          ensureDir(path.dirname(dest), 0o755)
          fs.copyFileSync(source, dest)
          fs.chmodSync(dest, 0o755)
          fs.writeFileSync(path.join(staging, "runtime", "opencode", "VERSION"), (opencodeVersion || "unknown") + "\n")
        } finally { fs.rmSync(home, { recursive: true, force: true }) }
        source = null
      }
    }
    if (source) {
      if (!fs.existsSync(source)) throw new Error("OpenCode binary not found: " + source)
      const dest = path.join(staging, "runtime", "opencode", platform === "win32" ? "opencode.exe" : "opencode")
      ensureDir(path.dirname(dest), 0o755)
      fs.copyFileSync(source, dest)
      fs.chmodSync(dest, 0o755)
      const info = spawnSync(source, ["--version"], { encoding: "utf8", timeout: 15000 })
      const match = String(info.stdout || info.stderr || "").match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
      opencodeVersion = match ? match[1] : "unknown"
      fs.writeFileSync(path.join(staging, "runtime", "opencode", "VERSION"), opencodeVersion + "\n")
    }
  }

  const manifest = {
    name: pkg.name, version: pkg.version, edition, platform, arch, builtAt: new Date().toISOString(),
    node: nodeVersion || "system (>=22)", opencode: opencodeVersion || (opts.withOpencode ? "auto-download on first start" : "auto-download on first start"),
  }
  writeJsonAtomic(path.join(staging, "release-manifest.json"), manifest, 0o644)

  const files = walkFiles(staging, name)
  const tarName = name + ".tar.gz"
  const tarBuffer = createTarGz(files)
  const tarPath = path.join(outDir, tarName)
  fs.writeFileSync(tarPath, tarBuffer)
  const sums = [sha256(tarBuffer) + "  " + tarName]
  let zipName = null
  if (opts.zip) {
    zipName = name + ".zip"
    const zipBuffer = createZip(files)
    fs.writeFileSync(path.join(outDir, zipName), zipBuffer)
    sums.push(sha256(zipBuffer) + "  " + zipName)
  }
  fs.writeFileSync(path.join(outDir, "SHA256SUMS"), sums.join("\n") + "\n")
  fs.rmSync(stagingRoot, { recursive: true, force: true })

  const shown = [tarPath, ...(zipName ? [path.join(outDir, zipName)] : [])]
  for (const file of shown) {
    const stat = fs.statSync(file)
    process.stdout.write("built " + path.relative(ROOT, file) + " (" + (stat.size / 1024 / 1024).toFixed(1) + " MB)\n")
  }
  process.stdout.write("manifest: " + JSON.stringify(manifest) + "\n")
  process.stdout.write("checksums: " + path.relative(ROOT, path.join(outDir, "SHA256SUMS")) + "\n")
}

main().catch((error) => { process.stderr.write((error?.stack || String(error)) + "\n"); process.exit(1) })
