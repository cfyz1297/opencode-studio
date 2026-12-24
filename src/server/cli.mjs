import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createPaths, resolveStudioHome } from "./app-paths.mjs"
import { loadSettings, saveSettings, DEFAULT_SETTINGS, mergeSettings } from "./settings.mjs"
import { ensureDir, existsSync, readJsonFile, writeJsonAtomic, removeIfExists } from "./fsutil.mjs"
import { Logger } from "./logger.mjs"
import { AuthService } from "./auth.mjs"
import { EngineManager } from "./engine.mjs"
import { ConnectionStore, basicAuthHeader } from "./connections.mjs"
import { HostServer } from "./host-server.mjs"
import { loadOrCreateMasterKey } from "./crypto-util.mjs"
import { installEngine, resolveBinary, runVersion, platformTarget, resolveEngineRelease, checkEngineUpdate } from "./opencode-installer.mjs"
import { AutoUpdater } from "./auto-updater.mjs"
import { buildDiagnostics, formatDiagnosticsText } from "./diagnostics.mjs"
import { openBrowserUrl } from "./browser.mjs"
import { redactText } from "../shared/redact.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = path.resolve(HERE, "..", "..")
const APP = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"))

function parseArgs(argv) {
  const args = [...argv]
  const command = args[0] && !args[0].startsWith("-") ? args.shift() : "start"
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") { positional.push(...args.slice(i + 1)); break }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      if (eq !== -1) flags[name] = arg.slice(eq + 1)
      else if (args[i + 1] !== undefined && !args[i + 1].startsWith("-")) flags[name] = args[++i]
      else flags[name] = true
    } else if (arg === "-h" || arg === "-v") {
      flags[arg === "-h" ? "help" : "version"] = true
    } else {
      positional.push(arg)
    }
  }
  return { command, flags, positional }
}

function printHelp() {
  process.stdout.write([
    "OpenCode Studio " + APP.version + " — self-contained OpenCode host and web app",
    "",
    "Usage: opencode-studio <command> [options]",
    "",
    "Commands:",
    "  start                 Start the studio host (default), download OpenCode if needed",
    "  open                  Open the UI in a browser (starts the host when needed)",
    "  status                Show host and engine status",
    "  stop                  Stop a running host",
    "  logs                  Print recent host or engine logs (--engine, --tail N)",
    "  install               Install the latest managed OpenCode 2 binary",
    "  update                Update the managed OpenCode 2 binary",
    "  pair                  Create a one-time LAN pairing link for a phone or another browser",
    "  diagnostics           Print a redacted diagnostics report",
    "  doctor                Check the environment and engine setup",
    "  version               Print the app version",
    "",
    "Options:",
    "  --home <dir>          Studio data directory (default: $OPENCODE_STUDIO_HOME or ~/.local/share/opencode-studio)",
    "  --port <n>            Local UI port (0 = ephemeral)",
    "  --no-open             Do not open a browser",
    "  --replace             Stop a healthy running host before starting a new one",
    "  --detach              Start in the background and print the login URL",
    "  --refresh             Force a fresh login link for the current host",
    "",
  ].join("\n"))
}

function context(flags) {
  const home = flags.home ? path.resolve(String(flags.home)) : resolveStudioHome(process.env)
  const paths = createPaths(home)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const settings = loadSettings(paths)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  return { home, paths, settings, masterKey }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function hostHealthy(runtime) {
  if (!runtime || !Number.isInteger(runtime.port) || runtime.port <= 0) return false
  try {
    const response = await fetch("http://127.0.0.1:" + runtime.port + "/studio/api/health", { signal: AbortSignal.timeout(5000) })
    if (!response.ok) return false
    const body = await response.json().catch(() => null)
    return Boolean(body?.ok && body?.app === "opencode-studio")
  } catch {
    return false
  }
}

export async function stopRuntime(paths, runtime) {
  if (runtime && pidAlive(runtime.pid)) {
    try { process.kill(runtime.pid, "SIGTERM") } catch (error) { if (error?.code !== "ESRCH") throw error }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && pidAlive(runtime.pid)) await new Promise((resolve) => setTimeout(resolve, 150))
    if (pidAlive(runtime.pid)) {
      try { process.kill(runtime.pid, "SIGKILL") } catch { /* ignore */ }
    }
  }
  removeIfExists(path.join(paths.root, "runtime.json"))
}

function readRuntime(paths) {
  const runtime = readJsonFile(path.join(paths.root, "runtime.json"), null)
  if (!runtime) return null
  return runtime
}

export async function hostFetch(runtime, paths, pathname, options = {}) {
  const token = readJsonFile(paths.hostToken, null)?.token
  const headers = { accept: "application/json", ...(options.headers || {}) }
  if (token) headers.authorization = "Bearer " + token
  if (options.body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch("http://127.0.0.1:" + runtime.port + pathname, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* text */ }
  if (!response.ok) {
    const error = new Error(json?.error?.message || json?.message || ("HTTP " + response.status))
    error.status = response.status
    error.code = json?.error?.code
    throw error
  }
  return json ?? text
}

async function ensureLoginLink(runtime, paths) {
  const result = await hostFetch(runtime, paths, "/studio/api/auth/local-link", { method: "POST", body: {} })
  return result.url
}

export async function waitForHost(paths, timeoutMs = 15_000, expectedPid = null) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const runtime = readRuntime(paths)
    if (runtime && pidAlive(runtime.pid) && (!expectedPid || runtime.pid === expectedPid)) {
      try {
        const response = await fetch("http://127.0.0.1:" + runtime.port + "/studio/api/health", { signal: AbortSignal.timeout(1000) })
        if (response.ok) return runtime
      } catch { /* still starting */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}

async function commandStart(flags, child = false) {
  const { paths, settings, masterKey, home } = context(flags)
  const existing = readRuntime(paths)
  if (existing) {
    // A PID from runtime.json can be recycled (especially in Android/PRoot), so trust only a healthy Studio host.
    const healthy = pidAlive(existing.pid) && await hostHealthy(existing)
    if (healthy && !flags.replace) {
      process.stdout.write("OpenCode Studio is already running at http://127.0.0.1:" + existing.port + "\n")
      process.stdout.write("Run 'opencode-studio open' to get a fresh login link.\n")
      process.exitCode = 2
      return
    }
    if (healthy) await stopRuntime(paths, existing)
    else removeIfExists(path.join(paths.root, "runtime.json"))
  }
  if (flags.port !== undefined) {
    const port = Number(flags.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid --port")
    settings.host.port = port
    saveSettings(paths, settings)
  }
  if (flags["no-open"]) settings.host.openBrowser = false
  const logger = new Logger(paths)
  logger.info("OpenCode Studio " + APP.version + " starting (home " + home + ")")
  const auth = new AuthService(paths, logger)
  const engine = new EngineManager({ paths, getSettings: () => settings, logger })
  const updater = new AutoUpdater({ engine, getSettings: () => settings, logger })
  const connections = new ConnectionStore(paths, masterKey, engine, logger)
  const staticDir = process.env.OPENCODE_STUDIO_DIST ? path.resolve(process.env.OPENCODE_STUDIO_DIST) : path.join(PACKAGE_ROOT, "dist")
  const host = new HostServer({
    paths,
    settings,
    logger,
    auth,
    engine,
    connections,
    appInfo: { name: APP.name, version: APP.version },
    staticDir,
    onSettingsChanged: () => updater.kick(),
  })
  const address = await host.listen()
  const runtime = {
    pid: process.pid,
    port: host.port,
    host: "127.0.0.1",
    url: address.url,
    home,
    startedAt: Date.now(),
    version: APP.version,
  }
  writeJsonAtomic(path.join(paths.root, "runtime.json"), runtime, 0o600)

  let loginUrl = null
  if (!child) {
    const code = auth.issueLoginCode({ kind: "login" })
    loginUrl = address.url + "/#login=" + encodeURIComponent(code)
    process.stdout.write("\nOpenCode Studio is ready:\n  " + loginUrl + "\n")
    process.stdout.write("The login link is valid for 5 minutes; run 'opencode-studio open' for a fresh one.\n\n")
    if (settings.host.openBrowser && !flags["no-open"]) await host.openBrowser(loginUrl)
  }

  // Start the local engine in the background; the UI shows download progress if a binary must be fetched.
  if (settings.engine.autoStart) {
    const binary = resolveBinary(paths, settings, process.env)
    if (!binary && !settings.engine.autoInstall) {
      logger.warn("OpenCode is not installed and engine.autoInstall is off. Install it from the UI or run 'opencode-studio install'.")
    } else {
      engine.start().catch((error) => logger.error("engine auto-start failed: " + (error?.message || error)))
    }
  }
  updater.start()

  let closing = false
  const shutdown = async (signal) => {
    if (closing) return
    closing = true
    updater.stop()
    logger.info("shutting down (" + signal + ")")
    try { await engine.stop() } catch { /* ignore */ }
    try { await host.close() } catch { /* ignore */ }
    removeIfExists(path.join(paths.root, "runtime.json"))
    process.exitCode = 0
  }
  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
  process.on("uncaughtException", (error) => logger.error("uncaught exception: " + (error?.stack || error)))
  process.on("unhandledRejection", (error) => logger.error("unhandled rejection: " + (error?.stack || error)))

  // Keep the process alive; closing the server ends it.
  await new Promise((resolve) => host.server.once("close", resolve))
}

async function commandOpen(flags) {
  const { paths } = context(flags)
  let runtime = readRuntime(paths)
  if (runtime && (!pidAlive(runtime.pid) || !(await hostHealthy(runtime)))) {
    removeIfExists(path.join(paths.root, "runtime.json"))
    runtime = null
  }
  if (!runtime) {
    if (flags.detach) {
      await startDetached(flags)
    } else {
      // Foreground start opens the browser and keeps running; this is the common double-click path.
      await commandStart(flags)
      return
    }
    runtime = await waitForHost(paths, 15_000)
    if (!runtime) throw new Error("The host did not start in time")
  }
  const url = await ensureLoginLink(runtime, paths)
  process.stdout.write(url + "\n")
  if (!flags["no-open"]) openBrowserUrl(url)
}

async function startDetached(flags) {
  const { paths, home } = context(flags)
  const existing = readRuntime(paths)
  if (existing && pidAlive(existing.pid) && await hostHealthy(existing) && !flags.replace) return existing
  const logFile = fs.openSync(path.join(paths.logsDir, "daemon.log"), "a", 0o600)
  const args = [path.join(PACKAGE_ROOT, "bin", "opencode-studio.mjs"), "start", "--child", "--home", home]
  if (flags.port !== undefined) args.push("--port", String(flags.port))
  if (flags.replace) args.push("--replace")
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", logFile, logFile], windowsHide: true })
  child.unref()
  const runtime = await waitForHost(paths, 20_000, child.pid)
  if (!runtime) throw new Error("The background host did not start; see " + path.join(paths.logsDir, "daemon.log"))
  return runtime
}

async function commandStatus(flags) {
  const { paths } = context(flags)
  const runtime = readRuntime(paths)
  if (!runtime || !pidAlive(runtime.pid)) {
    process.stdout.write("OpenCode Studio is not running.\n")
    process.exitCode = 1
    return
  }
  let data = null
  try { data = await hostFetch(runtime, paths, "/studio/api/bootstrap") } catch (error) { process.stdout.write("Host process exists (pid " + runtime.pid + ") but did not answer: " + error.message + "\n"); process.exitCode = 1; return }
  process.stdout.write(JSON.stringify({ runtime, app: data.app, engine: data.engine, connections: data.connections, lan: data.lan }, null, 2) + "\n")
}

async function commandStop(flags) {
  const { paths } = context(flags)
  const runtime = readRuntime(paths)
  if (!runtime || !pidAlive(runtime.pid)) { process.stdout.write("OpenCode Studio is not running.\n"); removeIfExists(path.join(paths.root, "runtime.json")); return }
  const wasAlive = await hostHealthy(runtime)
  if (!wasAlive) {
    removeIfExists(path.join(paths.root, "runtime.json"))
    process.stdout.write("OpenCode Studio is not running (stale runtime entry removed).\n")
    return
  }
  await stopRuntime(paths, runtime)
  process.stdout.write(pidAlive(runtime.pid) ? "Host did not stop in time (pid " + runtime.pid + ")\n" : "Stopped.\n")
}

function commandLogs(flags) {
  const { paths } = context(flags)
  const file = flags.engine ? paths.engineLog : paths.logFile
  const parsed = Number(flags.tail ?? 100)
  const tail = Number.isFinite(parsed) ? Math.max(1, Math.min(10_000, Math.trunc(parsed))) : 100
  if (!existsSync(file)) { process.stdout.write("No log file yet at " + file + "\n"); return }
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-tail)
  process.stdout.write(lines.join("\n") + "\n")
}

async function commandInstall(flags) {
  const { paths, settings } = context(flags)
  const logger = new Logger(paths)
  const target = platformTarget()
  if (!target) throw new Error("Unsupported platform: " + process.platform + "/" + process.arch)
  logger.info("installing OpenCode 2 for " + target.platform + "/" + target.arch + "...")
  const result = await installEngine({
    paths,
    settings,
    logger,
    target,
    onProgress: (progress) => {
      if (progress.phase === "download") process.stdout.write("\rdownloading: " + (progress.percent ?? 0) + "%   ")
      else process.stdout.write("\n" + progress.phase + "... ")
    },
  })
  process.stdout.write("\nInstalled OpenCode " + result.version + " at " + result.path + "\n")
}

async function commandUpdate(flags) {
  const { paths, settings } = context(flags)
  const runtime = readRuntime(paths)
  if (runtime && pidAlive(runtime.pid)) {
    const check = await hostFetch(runtime, paths, "/studio/api/host/update/check")
    if (!check.updateAvailable) { process.stdout.write("OpenCode is up to date (" + check.current + ").\n"); return }
    await hostFetch(runtime, paths, "/studio/api/host/update", { method: "POST", body: {} })
    process.stdout.write("Updating " + check.current + " -> " + check.latest + " ...\n")
    const deadline = Date.now() + 10 * 60_000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const status = await hostFetch(runtime, paths, "/studio/api/host/status")
      if (status.updating) continue
      if (status.lastError) throw new Error(status.lastError)
      if (status.state === "running" || status.version) { process.stdout.write("Updated to OpenCode " + status.version + ".\n"); return }
    }
    throw new Error("Timed out waiting for the update; check the diagnostics page")
  }
  const logger = new Logger(paths, { quiet: true })
  const result = await installEngine({ paths, settings, logger, target: platformTarget() })
  process.stdout.write("Installed OpenCode " + result.version + " at " + result.path + "\n")
}

async function commandPair(flags) {
  const { paths } = context(flags)
  const runtime = readRuntime(paths)
  if (!runtime || !pidAlive(runtime.pid)) throw new Error("Start the host first with 'opencode-studio start'")
  const result = await hostFetch(runtime, paths, "/studio/api/lan/pair", { method: "POST", body: { name: flags.name } })
  for (const link of result.links) process.stdout.write(link + "\n")
}

async function commandDiagnostics(flags) {
  const { paths } = context(flags)
  const runtime = readRuntime(paths)
  if (runtime && pidAlive(runtime.pid)) {
    try {
      const token = readJsonFile(paths.hostToken, null)?.token
      const response = await fetch("http://127.0.0.1:" + runtime.port + "/studio/api/host/diagnostics?format=text", { headers: { authorization: "Bearer " + token } })
      if (response.ok) { process.stdout.write(await response.text()); return }
    } catch { /* fall through */ }
  }
  process.stdout.write("OpenCode Studio " + APP.version + " is not running; run 'opencode-studio doctor' for a static report.\n")
}

async function commandDoctor(flags) {
  const { paths, settings } = context(flags)
  const logger = new Logger(paths, { quiet: true })
  const binary = resolveBinary(paths, settings, process.env)
  const target = platformTarget()
  const checks = []
  checks.push(["Node.js >= 22", Number(process.versions.node.split(".")[0]) >= 22, process.version])
  checks.push(["Platform", Boolean(target), process.platform + "/" + process.arch + (target ? " (" + target.kind + ")" : " (unsupported)")])
  checks.push(["Data directory writable", (() => { try { fs.accessSync(paths.root, fs.constants.W_OK); return true } catch { return false } })(), paths.root])
  checks.push(["OpenCode binary", Boolean(binary), binary ? binary.path + " (" + binary.version + ", " + binary.source + ")" : "not found; start will download it"])
  const opensslCandidates = ["/usr/bin/openssl", "/bin/openssl", "/usr/local/bin/openssl", process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "openssl") : null].filter(Boolean)
  checks.push(["openssl (LAN TLS)", process.platform === "win32" || opensslCandidates.some((candidate) => existsSync(candidate)), "needed only for LAN pairing"])
  checks.push(["Host token", existsSync(paths.hostToken), paths.hostToken])
  checks.push(["Web UI bundle", existsSync(path.join(PACKAGE_ROOT, "dist", "index.html")), path.join(PACKAGE_ROOT, "dist")])
  let update = null
  try {
    const result = await checkEngineUpdate(paths, settings, binary?.version || null)
    update = result
    checks.push(["Latest OpenCode release", true, result.latest + (result.updateAvailable ? " (update available)" : " (up to date)")])
  } catch (error) {
    checks.push(["Latest OpenCode release", false, redactText(error?.message || String(error))])
  }
  for (const [name, ok, detail] of checks) process.stdout.write((ok ? "OK  " : "WARN") + "  " + name.padEnd(28) + " " + detail + "\n")
  if (update?.updateAvailable) process.stdout.write("\nRun 'opencode-studio install' to install OpenCode " + update.latest + ".\n")
  if (!checks.every(([, ok]) => ok)) process.exitCode = 1
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags, positional } = parseArgs(argv)
  if (flags.help || command === "help") { printHelp(); return }
  if (flags.version || command === "version") { process.stdout.write(APP.version + "\n"); return }
  switch (command) {
    case "start":
      if (flags.detach && !flags.child) {
        const { paths } = context(flags)
        const runtime = await startDetached(flags)
        const url = await ensureLoginLink(runtime, paths)
        process.stdout.write("\nOpenCode Studio is running in the background:\n  " + url + "\n")
        process.stdout.write("Run 'opencode-studio stop' to stop it.\n\n")
        return
      }
      await commandStart(flags, Boolean(flags.child))
      return
    case "open":
      await commandOpen(flags)
      return
    case "status":
      await commandStatus(flags)
      return
    case "stop":
      await commandStop(flags)
      return
    case "logs":
      commandLogs(flags)
      return
    case "install":
      await commandInstall(flags)
      return
    case "update":
      await commandUpdate(flags)
      return
    case "pair":
      await commandPair(flags)
      return
    case "diagnostics":
      await commandDiagnostics(flags)
      return
    case "doctor":
      await commandDoctor(flags)
      return
    default:
      process.stderr.write("Unknown command: " + command + "\n\n")
      printHelp()
      process.exitCode = 1
  }
}
