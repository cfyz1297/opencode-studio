import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createPaths } from "../src/server/app-paths.mjs"
import { DEFAULT_SETTINGS, mergeSettings, saveSettings } from "../src/server/settings.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const cli = path.join(root, "bin", "opencode-studio.mjs")

function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-lock-"))
  const paths = createPaths(path.join(dir, "studio"))
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  saveSettings(paths, mergeSettings(DEFAULT_SETTINGS, {
    engine: { autoStart: false, autoInstall: false, path: "/nonexistent/opencode", autoRestart: false },
    host: { openBrowser: false },
    updates: { autoUpdate: false },
  }))
  return { dir, paths }
}

function startCli(home, extra = []) {
  const child = spawn(process.execPath, [cli, "start", "--no-open", "--home", home, "--port", "0", ...extra], { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
  child.stdoutText = ""
  child.stderrText = ""
  child.stdout.on("data", (chunk) => { child.stdoutText += String(chunk) })
  child.stderr.on("data", (chunk) => { child.stderrText += String(chunk) })
  return child
}

async function waitFor(fn, timeoutMs = 15000, interval = 120) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw new Error("waitFor timeout")
}

async function health(runtime) {
  try {
    const response = await fetch("http://127.0.0.1:" + runtime.port + "/studio/api/health", { signal: AbortSignal.timeout(600) })
    return response.ok
  } catch { return false }
}

async function waitRunning(paths) {
  return waitFor(async () => {
    const runtime = JSON.parse(fs.readFileSync(path.join(paths.root, "runtime.json"), "utf8"))
    return runtime && await health(runtime) ? runtime : null
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
    server.on("error", reject)
  })
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return
  child.kill("SIGTERM")
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 8000, 50).catch(() => {})
  if (child.exitCode === null) child.kill("SIGKILL")
}

test("CLI --replace stops a healthy previous host and keeps its process state clean", async () => {
  const { dir, paths } = tmpHome()
  let first, second
  try {
    first = startCli(paths.root)
    const runtimeA = await waitRunning(paths)
    second = startCli(paths.root, ["--replace"])
    const runtimeB = await waitFor(async () => {
      const runtime = JSON.parse(fs.readFileSync(path.join(paths.root, "runtime.json"), "utf8"))
      if (!runtime || runtime.pid === runtimeA.pid) return null
      return await health(runtime) ? runtime : null
    })
    assert.notEqual(runtimeB.pid, runtimeA.pid)
    assert.notEqual(runtimeB.port, runtimeA.port)
    await waitFor(() => first.exitCode !== null || first.signalCode !== null, 5000, 50)
    assert.ok(runtimeB.port > 0)
  } finally {
    await stopChild(first)
    await stopChild(second)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI ignores a stale runtime.json whose live PID has no healthy Studio host", async () => {
  const { dir, paths } = tmpHome()
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" })
  let host
  try {
    const deadPort = await freePort()
    fs.writeFileSync(path.join(paths.root, "runtime.json"), JSON.stringify({ pid: sleeper.pid, port: deadPort, host: "127.0.0.1", url: "http://127.0.0.1:" + deadPort, home: "/tmp/stale", startedAt: Date.now(), version: "0.1.0" }), { mode: 0o600 })
    host = startCli(paths.root)
    const runtime = await waitFor(async () => {
      const current = JSON.parse(fs.readFileSync(path.join(paths.root, "runtime.json"), "utf8"))
      if (!current || current.pid === sleeper.pid) return null
      return await health(current) ? current : null
    })
    assert.notEqual(runtime.pid, sleeper.pid)
    assert.ok(sleeper.exitCode === null, "an unrelated live PID must not be killed")
  } finally {
    await stopChild(host)
    try { sleeper.kill("SIGKILL") } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
