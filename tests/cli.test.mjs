import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { main, PACKAGE_ROOT, stopRuntime, hostFetch, waitForHost } from "../src/server/cli.mjs"
import crypto from "node:crypto"
import { createTarGz, createZip } from "../src/server/archive.mjs"
import { officialAssetName, platformTarget } from "../src/server/opencode-installer.mjs"
import { DEFAULT_SETTINGS, mergeSettings } from "../src/server/settings.mjs"

async function runCli(argv) {
  await new Promise((resolve) => setImmediate(resolve))
  const out = []
  const err = []
  const originalOut = process.stdout.write
  const originalErr = process.stderr.write
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true }
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true }
  process.exitCode = undefined
  let exitCode
  try {
    await main(argv)
  } finally {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
    exitCode = process.exitCode
    process.exitCode = undefined
  }
  return { stdout: out.join(""), stderr: err.join(""), exitCode }
}

test("CLI help, version and unknown command", async () => {
  const version = await runCli(["version"])
  assert.equal(version.stdout, "0.1.0\n")
  const help = await runCli(["--help"])
  assert.match(help.stdout, /Usage: opencode-studio <command>/)
  assert.match(help.stdout, /diagnostics/)
  assert.match((await runCli(["-h"])).stdout, /Usage: opencode-studio <command>/)
  assert.equal((await runCli(["-v"])).stdout, "0.1.0\n")
  assert.match((await runCli(["--help=1"])).stdout, /Usage: opencode-studio <command>/)
  assert.equal((await runCli(["version", "--"])).stdout, "0.1.0\n")
  const unknown = await runCli(["unknown-command"])
  assert.equal(unknown.exitCode, 1)
  assert.match(unknown.stderr, /Unknown command: unknown-command/)
  assert.match(unknown.stdout, /Usage: opencode-studio/)
})

test("CLI status stop logs pair diagnostics and doctor work with and without a host", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const originalFetch = globalThis.fetch
  let server = null
  let failBootstrap = false
  let failDiagnostics = false
  let updateAvailable = false
  let bootstrapMode = ""
  let healthStatus = 200
  let healthBody = { ok: true, app: "opencode-studio" }
  t.after(() => {
    globalThis.fetch = originalFetch
    server?.closeAllConnections?.()
    server?.close()
    process.exitCode = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })
  try {
    fs.writeFileSync(paths.logFile, "studio line 1\nstudio line 2\nstudio line 3\n")
    fs.writeFileSync(paths.engineLog, "engine line 1\nengine line 2\n")
    assert.equal((await runCli(["logs", "--home", dir, "--tail", "2"])).stdout.trim(), "studio line 2\nstudio line 3")
    assert.equal((await runCli(["logs", "--home", dir, "--engine"])).stdout.trim(), "engine line 1\nengine line 2")
    fs.rmSync(paths.logFile)
    assert.match((await runCli(["logs", "--home", dir])).stdout, /No log file yet/)
    const status = await runCli(["status", "--home", dir])
    assert.equal(status.exitCode, 1)
    assert.match(status.stdout, /not running/)
    const savedHomeEnv = process.env.OPENCODE_STUDIO_HOME
    process.env.OPENCODE_STUDIO_HOME = dir
    try {
      assert.match((await runCli(["status"])).stdout, /not running/)
    } finally {
      if (savedHomeEnv === undefined) delete process.env.OPENCODE_STUDIO_HOME
      else process.env.OPENCODE_STUDIO_HOME = savedHomeEnv
    }
    const child = spawn(process.execPath, ["-e", "0"])
    await once(child, "exit")
    writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: child.pid, port: 1 }, 0o600)
    const stop = await runCli(["stop", "--home", dir])
    assert.match(stop.stdout, /not running/)
    assert.equal(fs.existsSync(path.join(paths.root, "runtime.json")), false)
    for (const badPid of ["bad", 0, -1]) {
      writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: badPid, port: 1 }, 0o600)
      assert.match((await runCli(["status", "--home", dir])).stdout, /not running/)
      fs.rmSync(path.join(paths.root, "runtime.json"), { force: true })
    }
    for (const badPort of [0, "x"]) {
      writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port: badPort }, 0o600)
      assert.match((await runCli(["stop", "--home", dir])).stdout, /stale runtime entry removed/)
      assert.equal(fs.existsSync(path.join(paths.root, "runtime.json")), false)
    }
    await assert.rejects(runCli(["pair", "--home", dir]), /Start the host first/)
    assert.match((await runCli(["diagnostics", "--home", dir])).stdout, /is not running/)
    server = http.createServer((req, res) => {
      req.resume()
      if (req.url === "/studio/api/bootstrap" && failBootstrap) {
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "broken" } }))
      } else if (req.url === "/studio/api/bootstrap" && bootstrapMode === "top") {
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ message: "top message" }))
      } else if (req.url === "/studio/api/bootstrap" && bootstrapMode === "text") {
        res.writeHead(500, { "content-type": "text/plain" })
        res.end("boom")
      } else if (req.url === "/studio/api/bootstrap" && bootstrapMode === "empty") {
        res.writeHead(500, { "content-type": "application/json" })
        res.end()
      } else if (req.url === "/studio/api/bootstrap") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ app: { name: "opencode-studio", version: "0.1.0" }, engine: { state: "running", version: "2.6.7" }, connections: [], lan: { enabled: false } }))
      } else if (req.url === "/studio/api/lan/pair") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ links: ["https://192.168.1.5:4780/#pair=test"] }))
      } else if (req.url === "/studio/api/health") {
        res.writeHead(healthStatus, { "content-type": "application/json" })
        res.end(JSON.stringify(healthBody))
      } else if (req.url === "/studio/api/host/update/check") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ updateAvailable, current: "2.6.7", latest: updateAvailable ? "2.6.8" : "2.6.7" }))
      } else if (req.url === "/studio/api/host/update") {
        res.writeHead(202, { "content-type": "application/json" })
        res.end(JSON.stringify({ accepted: true }))
      } else if (req.url === "/studio/api/host/status") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ state: "running", version: "2.6.8", updating: false }))
      } else if (req.url?.startsWith("/studio/api/host/diagnostics") && failDiagnostics) {
        res.writeHead(500, { "content-type": "text/plain" })
        res.end("boom")
      } else if (req.url?.startsWith("/studio/api/host/diagnostics")) {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("diagnostics text")
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port: server.address().port, host: "127.0.0.1" }, 0o600)
    for (const [statusCode, body] of [[500, { ok: true, app: "opencode-studio" }], [200, { ok: false, app: "opencode-studio" }], [200, { ok: true, app: "other" }]]) {
      healthStatus = statusCode
      healthBody = body
      writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port: server.address().port, host: "127.0.0.1" }, 0o600)
      assert.match((await runCli(["stop", "--home", dir])).stdout, /stale runtime entry removed/)
      assert.equal(fs.existsSync(path.join(paths.root, "runtime.json")), false)
    }
    healthStatus = 200
    healthBody = { ok: true, app: "opencode-studio" }
    writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port: server.address().port, host: "127.0.0.1" }, 0o600)
    const liveStatus = await runCli(["status", "--home", dir])
    assert.equal(JSON.parse(liveStatus.stdout).engine.state, "running")
    assert.match((await runCli(["pair", "--home", dir, "--name", "Phone"])).stdout, /#pair=test/)
    assert.equal((await runCli(["diagnostics", "--home", dir])).stdout, "diagnostics text")
    writeJsonAtomic(paths.hostToken, { token: "test-token" }, 0o600)
    assert.equal((await runCli(["diagnostics", "--home", dir])).stdout, "diagnostics text")
    failDiagnostics = true
    assert.match((await runCli(["diagnostics", "--home", dir])).stdout, /is not running/)
    failDiagnostics = false
    failBootstrap = true
    const brokenStatus = await runCli(["status", "--home", dir])
    assert.equal(brokenStatus.exitCode, 1)
    assert.match(brokenStatus.stdout, /did not answer/)
    failBootstrap = false
    for (const [mode, expected] of [["top", "top message"], ["text", "HTTP 500"], ["empty", "HTTP 500"]]) {
      bootstrapMode = mode
      const failedStatus = await runCli(["status", "--home", dir])
      assert.equal(failedStatus.exitCode, 1)
      assert.match(failedStatus.stdout, new RegExp("did not answer.*" + expected))
    }
    bootstrapMode = ""
    fs.rmSync(path.join(paths.root, "runtime.json"))
    globalThis.fetch = async () => { throw new Error("offline") }
    writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port: server.address().port, host: "127.0.0.1" }, 0o600)
    assert.match((await runCli(["stop", "--home", dir])).stdout, /stale runtime entry removed/)
    assert.equal(fs.existsSync(path.join(paths.root, "runtime.json")), false)
    const doctor = await runCli(["doctor", "--home", dir])
    assert.match(doctor.stdout, /OK\s+Node\.js >= 22/)
    assert.match(doctor.stdout, /Latest OpenCode release/)
    const originalAccessSync = fs.accessSync
    const originalPrefix = process.env.PREFIX
    try {
      fs.accessSync = () => { throw new Error("denied") }
      process.env.PREFIX = "/custom"
      globalThis.fetch = async () => { throw {} }
      const problematic = await runCli(["doctor", "--home", dir])
      assert.equal(problematic.exitCode, 1)
      assert.match(problematic.stdout, /WARN\s+Data directory writable/)
      assert.match(problematic.stdout, /WARN\s+Latest OpenCode release/)
    } finally {
      fs.accessSync = originalAccessSync
      if (originalPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = originalPrefix
    }
    globalThis.fetch = originalFetch
    const hostChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    await once(hostChild, "spawn")
    t.after(() => { try { hostChild.kill("SIGKILL") } catch { /* ignore */ } })
    writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: hostChild.pid, port: server.address().port, host: "127.0.0.1" }, 0o600)
    const update = await runCli(["update", "--home", dir])
    assert.match(update.stdout, /up to date/i)
    updateAvailable = true
    const liveUpdate = await runCli(["update", "--home", dir])
    assert.match(liveUpdate.stdout, /Updated to OpenCode 2\.6\.8/)
    updateAvailable = false
    const stopped = await runCli(["stop", "--home", dir])
    assert.match(stopped.stdout, /Stopped\./)
    assert.equal(fs.existsSync(path.join(paths.root, "runtime.json")), false)
  } finally {
    process.exitCode = undefined
  }
})

test("CLI flags, open, install and update commands work with a mocked release", async (t) => {
  const showHelp = await runCli(["-h"])
  assert.match(showHelp.stdout, /Usage: opencode-studio/)
  const showVersion = await runCli(["-v"])
  assert.equal(showVersion.stdout, "0.1.0\n")
  const helpCommand = await runCli(["help"])
  assert.match(helpCommand.stdout, /Commands:/)
  assert.equal((await runCli(["version", "--", "ignored"])).stdout, "0.1.0\n")
  assert.equal((await runCli(["version", "--unknown"])).stdout, "0.1.0\n")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-install-"))
  const paths = createPaths(dir)
  for (const item of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads]) ensureDir(item, 0o700)
  const target = platformTarget()
  assert.ok(target)
  const version = "9.9.9"
  let remoteVersion = version
  const isZip = target.kind === "termux" || target.suffix === "zip"
  const archiveName = target.kind === "termux" ? "opencode-termux-v" + version + "-android-aarch64.zip" : officialAssetName(target)
  const script = "#!/bin/sh\necho 'opencode " + version + "'\n"
  const archive = isZip ? createZip([{ name: "opencode", data: script, mode: 0o755 }]) : createTarGz([{ name: "opencode", data: script, mode: 0o755 }])
  const hash = crypto.createHash("sha256").update(archive).digest("hex")
  const checksumName = target.kind === "termux" ? archiveName + ".sha256" : "SHA256SUMS"
  const checksumText = hash + "  " + archiveName + "\n"
  let port = 0
  const server = http.createServer((req, res) => {
    req.resume()
    if (req.url === "/asset") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": archive.length })
      res.end(archive)
    } else if (req.url === "/studio/api/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, app: "opencode-studio" }))
    } else if (req.url === "/studio/api/auth/local-link") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ url: "http://127.0.0.1:" + port + "/#login=test" }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  port = server.address().port
  const base = "http://127.0.0.1:" + port
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const value = String(url)
    if (value.includes("api.github.com/repos/")) {
      return new Response(JSON.stringify({
        tag_name: "v" + remoteVersion,
        assets: [
          { name: archiveName, browser_download_url: base + "/asset", size: archive.length },
          { name: checksumName, browser_download_url: "http://checksum.test/" + checksumName, size: checksumText.length },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (value.startsWith("http://checksum.test/")) return new Response(checksumText, { status: 200 })
    return originalFetch(url, options)
  }
  t.after(() => {
    globalThis.fetch = originalFetch
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  writeJsonAtomic(path.join(paths.root, "runtime.json"), { pid: process.pid, port, host: "127.0.0.1" }, 0o600)
  const opened = await runCli(["open", "--home", dir, "--no-open"])
  assert.match(opened.stdout, /#login=test/)
  fs.rmSync(path.join(paths.root, "runtime.json"))
  const installed = await runCli(["install", "--home", dir])
  assert.match(installed.stdout, /Installed OpenCode 9\.9\.9/)
  assert.equal(fs.existsSync(path.join(paths.engineBinDir, "opencode")), true)
  const updated = await runCli(["update", "--home", dir])
  assert.match(updated.stdout, /Installed OpenCode 9\.9\.9/)
  remoteVersion = "99.0.0"
  const doctorUpdate = await runCli(["doctor", "--home", dir])
  assert.equal(doctorUpdate.exitCode, 1)
  assert.match(doctorUpdate.stdout, /update available/)
  assert.match(doctorUpdate.stdout, /opencode-studio install/)
  remoteVersion = version
  const logs = await runCli(["logs", "--home", dir, "--tail=1"])
  assert.ok(typeof logs.stdout === "string")
})

test("CLI detached open and start commands manage a background host", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-detach-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  writeJsonAtomic(paths.settings, mergeSettings(DEFAULT_SETTINGS, {
    engine: { autoStart: true, autoInstall: false },
    updates: { autoUpdate: false },
    host: { port: 0, openBrowser: false },
    lan: { enabled: false },
  }), 0o600)
  const runtimeFile = path.join(paths.root, "runtime.json")
  await assert.rejects(runCli(["start", "--port", "abc", "--home", dir]), /Invalid --port/)
  await assert.rejects(runCli(["start", "--port=-1", "--home", dir]), /Invalid --port/)
  await assert.rejects(runCli(["start", "--port", "70000", "--home", dir]), /Invalid --port/)
  const killDetached = () => {
    try {
      const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf8"))
      if (runtime?.pid) process.kill(runtime.pid, "SIGKILL")
    } catch { /* already stopped */ }
  }
  t.after(async () => {
    killDetached()
    await new Promise((resolve) => setTimeout(resolve, 150))
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* detached child may still exit */ }
  })
  const opened = await runCli(["open", "--detach", "--home", dir, "--no-open"])
  assert.match(opened.stdout, /http:\/\/127\.0\.0\.1:\d+\//)
  assert.equal(fs.existsSync(runtimeFile), true)
  const openRunning = await runCli(["open", "--home", dir, "--no-open"])
  assert.match(openRunning.stdout, /http:\/\/127\.0\.0\.1:\d+\//)
  const startedExisting = await runCli(["start", "--detach", "--home", dir, "--port", "0"])
  assert.match(startedExisting.stdout, /running in the background/)
  const replaced = await runCli(["start", "--detach", "--replace", "--home", dir, "--port", "0"])
  assert.match(replaced.stdout, /running in the background/)
  assert.equal(fs.existsSync(runtimeFile), true)
  const alreadyRunning = await runCli(["start", "--home", dir, "--port", "0"])
  assert.equal(alreadyRunning.exitCode, 2)
  assert.match(alreadyRunning.stdout, /already running/)
  const stopped = await runCli(["stop", "--home", dir])
  assert.match(stopped.stdout, /Stopped\./)
  writeJsonAtomic(runtimeFile, { pid: 999999, port: 1 }, 0o600)
  const staleOpen = await runCli(["open", "--detach", "--home", dir, "--no-open"])
  assert.match(staleOpen.stdout, /http:\/\/127\.0\.0\.1:\d+\//)
  const started = await runCli(["start", "--detach", "--home", dir, "--port", "0"])
  assert.match(started.stdout, /running in the background/)
  assert.equal(fs.existsSync(runtimeFile), true)
  const stoppedAgain = await runCli(["stop", "--home", dir])
  assert.match(stoppedAgain.stdout, /Stopped\./)
  const logHome = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-logs-"))
  const logPaths = createPaths(logHome)
  ensureDir(logPaths.logsDir, 0o700)
  t.after(() => { fs.rmSync(logHome, { recursive: true, force: true }) })
  const noLogs = await runCli(["logs", "--home", logHome])
  assert.match(noLogs.stdout, /No log file yet/)
  fs.writeFileSync(logPaths.logFile, "line1\nline2\nline3\n")
  const lastLogs = await runCli(["logs", "--tail", "2", "--home", logHome])
  assert.match(lastLogs.stdout, /line2\nline3/)
  assert.doesNotMatch(lastLogs.stdout, /line1/)
  const badTail = await runCli(["logs", "--tail", "abc", "--home", logHome])
  assert.match(badTail.stdout, /line1/)
  assert.equal((await runCli(["version", "-x"])).stdout, "0.1.0\n")
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  try {
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true })
    const unsupportedDoctor = await runCli(["doctor", "--home", dir])
    assert.equal(unsupportedDoctor.exitCode, 1)
    assert.match(unsupportedDoctor.stdout, /Unsupported|unsupported/)
    await assert.rejects(runCli(["install", "--home", dir]), /Unsupported platform/)
  } finally {
    if (descriptor) Object.defineProperty(process, "platform", descriptor)
  }
})

test("CLI stop removes runtime when health returns invalid JSON", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-stale-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const server = http.createServer((req, res) => {
    req.resume()
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("not-json")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const runtimeFile = path.join(paths.root, "runtime.json")
  writeJsonAtomic(runtimeFile, { pid: process.pid, port: server.address().port }, 0o600)
  const stopped = await runCli(["stop", "--home", dir])
  assert.match(stopped.stdout, /stale runtime entry removed/)
  assert.equal(fs.existsSync(runtimeFile), false)
})

test("CLI helpers cover forced stop, text hostFetch and waiting retries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-helpers-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] })
  t.after(() => { try { child.kill("SIGKILL") } catch { /* ignore */ } })
  await once(child.stdout, "data")
  const runtimeFile = path.join(paths.root, "runtime.json")
  writeJsonAtomic(runtimeFile, { pid: child.pid, port: 1 }, 0o600)
  const originalNow = Date.now
  let nowCalls = 0
  Date.now = () => originalNow() + (nowCalls++ === 0 ? 0 : 20_000)
  try {
    await stopRuntime(paths, { pid: child.pid, port: 1 })
  } finally {
    Date.now = originalNow
  }
  assert.equal(fs.existsSync(runtimeFile), false)
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response("plain text", { status: 200, headers: { "content-type": "text/plain" } })
    assert.equal(await hostFetch({ port: 4321 }, paths, "/plain"), "plain text")
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
    assert.deepEqual(await hostFetch({ port: 4321 }, paths, "/json"), { ok: true })
    writeJsonAtomic(runtimeFile, { pid: process.pid, port: 4321, host: "127.0.0.1" }, 0o600)
    let attempts = 0
    globalThis.fetch = async () => {
      attempts += 1
      if (attempts === 1) throw new Error("warming")
      return new Response(JSON.stringify({ ok: true, app: "opencode-studio" }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const runtime = await waitForHost(paths, 2000)
    assert.equal(runtime.port, 4321)
    assert.ok(attempts >= 2)
    globalThis.fetch = async () => { throw new Error("offline") }
    assert.equal(await waitForHost(paths, 1), null)
  } finally {
    globalThis.fetch = originalFetch
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI foreground open warns when OpenCode is missing and autoInstall is off", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-fg-missing-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  writeJsonAtomic(paths.settings, mergeSettings(DEFAULT_SETTINGS, {
    engine: { path: path.join(dir, "missing-opencode"), autoStart: true, autoInstall: false, autoRestart: false },
    updates: { autoUpdate: false },
    host: { port: 0, openBrowser: false },
    lan: { enabled: false },
  }), 0o600)
  const runtimeFile = path.join(paths.root, "runtime.json")
  const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, "bin", "opencode-studio.mjs"), "open", "--home", dir, "--port", "0", "--no-open"], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stderr.on("data", (chunk) => { output += chunk })
  t.after(() => {
    try { child.kill("SIGKILL") } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !(output.includes("OpenCode Studio is ready") && output.includes("not installed")) && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.match(output, /OpenCode Studio is ready/, output)
  assert.match(output, /not installed/, output)
  assert.equal(fs.existsSync(runtimeFile), true)
  child.kill("SIGINT")
  const [code] = await once(child, "exit")
  assert.equal(code, 0, output)
  assert.equal(fs.existsSync(runtimeFile), false)
})

test("CLI foreground open prints a login link and shuts down on SIGTERM", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-fg-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  writeJsonAtomic(paths.settings, mergeSettings(DEFAULT_SETTINGS, {
    engine: { autoStart: false, autoInstall: false },
    updates: { autoUpdate: false },
    host: { port: 0, openBrowser: false },
    lan: { enabled: false },
  }), 0o600)
  const runtimeFile = path.join(paths.root, "runtime.json")
  const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, "bin", "opencode-studio.mjs"), "open", "--home", dir, "--no-open", "--port", "0"], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, OPENCODE_STUDIO_DIST: path.join(PACKAGE_ROOT, "dist") },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  t.after(() => {
    try { child.kill("SIGKILL") } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !stdout.includes("OpenCode Studio is ready") && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.match(stdout, /OpenCode Studio is ready/, stderr)
  assert.match(stdout, /http:\/\/127\.0\.0\.1:\d+\/#login=/)
  assert.equal(fs.existsSync(runtimeFile), true)
  const loginMatch = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/#login=([^\s]+)/)
  const childBase = "http://127.0.0.1:" + loginMatch[1]
  const loginResponse = await fetch(childBase + "/studio/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: childBase },
    body: JSON.stringify({ code: decodeURIComponent(loginMatch[2]) }),
  })
  assert.equal(loginResponse.status, 200)
  const childCookie = (loginResponse.headers.get("set-cookie") || "").split(";")[0]
  const settingsResponse = await fetch(childBase + "/studio/api/settings", {
    method: "PATCH",
    headers: { cookie: childCookie, "content-type": "application/json", "x-ocstudio-request": "1" },
    body: JSON.stringify({ updates: { autoUpdate: false } }),
  })
  assert.equal(settingsResponse.status, 200)
  child.kill("SIGINT")
  child.kill("SIGINT")
  const [code] = await once(child, "exit")
  assert.equal(code, 0, stderr)
  assert.equal(fs.existsSync(runtimeFile), false)
})

test("CLI foreground open starts a failing auto-start engine and opens the browser best-effort", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-fg-engine-"))
  const paths = createPaths(dir)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const failingEngine = path.join(dir, "failing-opencode")
  fs.writeFileSync(failingEngine, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'opencode 2.0.0'; exit 0; fi\nexit 2\n", { mode: 0o755 })
  writeJsonAtomic(paths.settings, mergeSettings(DEFAULT_SETTINGS, {
    engine: { path: failingEngine, autoStart: true, autoInstall: false, autoRestart: false },
    updates: { autoUpdate: false },
    host: { port: 0, openBrowser: true },
    lan: { enabled: false },
  }), 0o600)
  const preloadFile = path.join(dir, "inject-process-errors.cjs")
  fs.writeFileSync(preloadFile, [
    'setTimeout(() => { throw new Error("injected uncaught") }, 700)',
    'setTimeout(() => { process.emit("uncaughtException", {}) }, 760)',
    'setTimeout(() => { Promise.reject(new Error("injected rejection")) }, 820)',
    'setTimeout(() => { process.emit("unhandledRejection", {}) }, 880)',
  ].join("\n"))
  const runtimeFile = path.join(paths.root, "runtime.json")
  const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, "bin", "opencode-studio.mjs"), "open", "--home", dir, "--port", "0"], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, PATH: "", NODE_OPTIONS: "--require " + preloadFile },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  t.after(() => {
    try { child.kill("SIGKILL") } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !(stdout.includes("OpenCode Studio is ready") && stderr.includes("engine auto-start failed") && stderr.includes("uncaught exception") && stderr.includes("unhandled rejection")) && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.match(stdout, /OpenCode Studio is ready/, stderr)
  assert.match(stderr, /engine auto-start failed/, stderr)
  assert.match(stderr, /injected uncaught/, stderr)
  assert.match(stderr, /injected rejection/, stderr)
  assert.equal(fs.existsSync(runtimeFile), true)
  child.kill("SIGTERM")
  const [code] = await once(child, "exit")
  assert.equal(code, 0, stderr)
  assert.equal(fs.existsSync(runtimeFile), false)
})
