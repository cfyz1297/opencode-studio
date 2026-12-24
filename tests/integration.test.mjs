import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { loadOrCreateMasterKey } from "../src/server/crypto-util.mjs"
import { AuthService } from "../src/server/auth.mjs"
import { Logger } from "../src/server/logger.mjs"
import { EngineManager } from "../src/server/engine.mjs"
import { ConnectionStore } from "../src/server/connections.mjs"
import { HostServer } from "../src/server/host-server.mjs"
import { DEFAULT_SETTINGS, mergeSettings, saveSettings } from "../src/server/settings.mjs"
import { SseParser } from "../src/shared/sse.mjs"
import { parseVersion } from "../src/shared/versions.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, "..")

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
    server.on("error", reject)
  })
}

function findOpencode() {
  const candidates = [process.env.OPENCODE_TEST_BIN, "/root/workspace/.research/opencode-api/opencode", path.join(PROJECT, "runtime", "opencode", "opencode")].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* keep looking */ }
  }
  return null
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const result = await fn()
      if (result) return result
    } catch (error) { lastError = error }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + lastError.message : ""))
}

function openEvents(url, headers) {
  const controller = new AbortController()
  const events = []
  const waiters = new Set()
  const ready = fetch(url, { headers, signal: controller.signal }).then(async (response) => {
    if (!response.ok || !response.body) throw new Error("SSE failed with " + response.status)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const parser = new SseParser((frame) => {
      const event = frame && typeof frame.data === "object" ? frame.data : null
      if (!event?.type) return
      events.push(event)
      for (const waiter of [...waiters]) {
        if (waiter.predicate(event)) {
          waiters.delete(waiter)
          clearTimeout(waiter.timer)
          waiter.resolve(event)
        }
      }
    })
    ;(async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          parser.push(decoder.decode(value, { stream: true }))
        }
      } catch { /* aborted */ }
    })()
    return response
  })
  return {
    ready,
    events,
    waitFor(predicate, timeoutMs = 25000) {
      const existing = [...events].reverse().find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: setTimeout(() => { waiters.delete(waiter); reject(new Error("Timed out waiting for SSE event; saw: " + [...new Set(events.map((e) => e.type))].join(", "))) }, timeoutMs) }
        waiters.add(waiter)
      })
    },
    close() { controller.abort() },
  }
}

const BIN = findOpencode()

test("full Studio host + real OpenCode 2 + mock provider", { timeout: 240000, skip: BIN ? false : "No OpenCode 2 binary found (set OPENCODE_TEST_BIN)" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-integration-"))
  const paths = createPaths(path.join(root, "studio"))
  for (const dir of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir, paths.lanDir]) ensureDir(dir, 0o700)
  const work = path.join(root, "work")
  ensureDir(work, 0o700)
  fs.writeFileSync(path.join(work, "hello.txt"), "hello from workspace\n")
  try {
    spawnSync("git", ["init", "-q"], { cwd: work })
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: work })
    spawnSync("git", ["config", "user.name", "Test"], { cwd: work })
    spawnSync("git", ["add", "."], { cwd: work })
    spawnSync("git", ["commit", "-qm", "init"], { cwd: work })
  } catch { /* git is optional for most checks */ }
  const staticDir = path.join(root, "static")
  ensureDir(staticDir, 0o700)
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>studio</title>")

  const mockPort = await freePort()
  const mock = spawn(process.execPath, [path.join(HERE, "fixtures", "mock-openai.mjs"), String(mockPort)], { stdio: ["ignore", "pipe", "pipe"] })
  let mockLog = ""
  mock.stdout.on("data", (chunk) => { mockLog += chunk.toString() })
  mock.stderr.on("data", (chunk) => { mockLog += chunk.toString() })

  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  ensureDir(env.HOME, 0o700)
  ensureDir(path.join(env.XDG_CONFIG_HOME, "opencode"), 0o700)
  writeJsonAtomic(path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json"), {
    "$schema": "https://opencode.ai/config.json",
    update: "disable",
    providers: {
      mock: {
        name: "Mock Provider",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "http://127.0.0.1:" + mockPort + "/v1", apiKey: "mock-key" },
        models: { "mock-model": { name: "Mock Model", capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true }, limit: { context: 100000, output: 8000 }, cost: { input: 0, output: 0 } } },
      },
    },
  }, 0o600)

  const logger = new Logger(paths, { quiet: true })
  const auth = new AuthService(paths, logger)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  let settings = mergeSettings(DEFAULT_SETTINGS, {
    engine: { path: BIN, autoStart: false, autoInstall: false, autoRestart: false, cwd: work, port: 0, hostname: "127.0.0.1" },
    host: { openBrowser: false },
    lan: { enabled: false },
  })
  saveSettings(paths, settings)
  const engine = new EngineManager({ paths, getSettings: () => settings, logger, env })
  const connections = new ConnectionStore(paths, masterKey, engine, logger)
  const host = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir, env })
  await host.listen()
  const base = "http://127.0.0.1:" + host.port
  const headers = { authorization: "Bearer " + auth.hostToken, "x-ocstudio-request": "1" }
  const api = async (pathname, options = {}) => {
    const response = await fetch(base + pathname, {
      method: options.method || "GET",
      headers: { ...headers, ...(options.raw ? {} : { accept: "application/json" }), ...(options.body !== undefined ? { "content-type": "application/json" } : {}) },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    if (options.raw) return response
    const text = await response.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = text }
    if (!response.ok) throw new Error((options.method || "GET") + " " + pathname + " -> " + response.status + " " + text.slice(0, 300))
    return json
  }
  const oc = (method, pathname, body) => api("/studio/api/conn/local/oc" + pathname, { method, body })
  let stream = null

  t.after(async () => {
    try { stream?.close() } catch { /* ignore */ }
    try { await engine.stop() } catch { /* ignore */ }
    try { await host.close() } catch { /* ignore */ }
    try { mock.kill("SIGTERM") } catch { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 200))
    fs.rmSync(root, { recursive: true, force: true })
  })

  // Mock provider must be reachable per environment
  await waitUntil(async () => {
    const response = await fetch("http://127.0.0.1:" + mockPort + "/v1/models")
    return response.ok
  }, 10000, "mock provider")

  const started = await api("/studio/api/host/start", { method: "POST", body: {} })
  assert.equal(started.status.state, "running")
  assert.ok(parseVersion(started.status.version).major >= 2)
  assert.equal(started.status.binaryPath, BIN)

  const models = await waitUntil(async () => {
    const data = await oc("GET", "/api/model")
    const list = data?.data || []
    return list.some((model) => model.providerID === "mock" && model.id === "mock-model") ? list : null
  }, 60000, "mock model catalog")
  assert.ok(models.length >= 1)

  // open the event stream through the studio proxy
  stream = openEvents(base + "/studio/api/conn/local/oc/api/event", { ...headers, accept: "text/event-stream" })
  await stream.ready
  await stream.waitFor((event) => event.type === "server.connected", 10000)

  const created = await oc("POST", "/api/session", {
    title: "Integration session",
    location: { directory: work },
    model: { providerID: "mock", id: "mock-model" },
    agent: "build",
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
  })
  const sid = created.data.id
  assert.ok(sid.startsWith("ses_"))

  const succeededCount = (sessionID) => stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sessionID).length

  // 1. plain streaming answer
  let completions = succeededCount(sid)
  const prompt1 = await oc("POST", "/api/session/" + sid + "/prompt", { text: "Say hello" })
  assert.equal(prompt1.data.type, "user")
  await waitUntil(() => succeededCount(sid) > completions, 30000, "first execution")
  const events1 = stream.events.filter((event) => event.data?.sessionID === sid)
  assert.ok(events1.some((event) => event.type === "session.text.delta"), "expected streamed text deltas")
  const listing = await oc("GET", "/api/session/" + sid + "/message?limit=20")
  const assistant = listing.data.find((message) => message.type === "assistant")
  assert.ok(assistant)
  assert.match(assistant.content.map((part) => part.text || "").join(""), /Hello from mock!/)

  // 2. tool call requiring permission (shell)
  completions = succeededCount(sid)
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "please run echo" })
  const asked = await stream.waitFor((event) => event.type === "permission.asked" && event.data?.sessionID === sid, 30000)
  assert.equal(asked.data.action, "shell")
  const pending = await oc("GET", "/api/session/" + sid + "/permission")
  const request = pending.data.find((item) => item.id === asked.data.id)
  assert.ok(request, "permission should be listed")
  await oc("POST", "/api/session/" + sid + "/permission/" + request.id + "/reply", { decision: "once", message: null })
  await stream.waitFor((event) => event.type === "permission.replied" && event.data?.sessionID === sid, 15000)
  await waitUntil(() => succeededCount(sid) > completions, 30000, "shell execution")
  const listing2 = await oc("GET", "/api/session/" + sid + "/message?limit=40")
  const shellPart = listing2.data.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((part) => part.type === "tool" && part.name === "shell")
  assert.ok(shellPart, "expected shell tool part")
  assert.equal(shellPart.state.status, "completed")
  assert.match(shellPart.state.content.map((item) => item.text || "").join(""), /mock-hello/)
  const finalTexts = listing2.data.filter((message) => message.type === "assistant").flatMap((message) => (message.content || []).filter((part) => part.type === "text").map((part) => part.text)).join("\n")
  assert.match(finalTexts, /Done with tool/)

  // 3. question form lifecycle
  completions = succeededCount(sid)
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "ask me something" })
  const formEvent = await stream.waitFor((event) => event.type === "form.created" && event.data?.form?.sessionID === sid, 30000)
  const forms = await oc("GET", "/api/session/" + sid + "/form")
  assert.ok(forms.data.some((form) => form.id === formEvent.data.form.id))
  await oc("POST", "/api/session/" + sid + "/form/" + formEvent.data.form.id + "/reply", { answer: { q0: "Red" } })
  await stream.waitFor((event) => event.type === "form.replied" && event.data?.sessionID === sid, 15000)
  await waitUntil(() => succeededCount(sid) > completions, 30000, "question execution")

  // 4. interrupt a slow stream
  const interruptedBefore = stream.events.filter((event) => event.type === "session.execution.interrupted" && event.data?.sessionID === sid).length
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "give a slow answer please" })
  await stream.waitFor((event) => event.type === "session.text.delta" && event.data?.sessionID === sid && /Slow/.test(event.data?.delta || ""), 30000)
  await oc("POST", "/api/session/" + sid + "/interrupt", {})
  await waitUntil(() => stream.events.filter((event) => event.type === "session.execution.interrupted" && event.data?.sessionID === sid).length > interruptedBefore || succeededCount(sid) > completions + 1, 20000, "interrupt event")
  const active = await oc("GET", "/api/session/active")
  await waitUntil(async () => {
    const current = await oc("GET", "/api/session/active")
    return !current.data?.[sid]
  }, 15000, "session idle after interrupt").catch(() => {})

  // 5. inbox queue: keep a message queued while a slow turn runs, then cancel it
  const queued = await oc("POST", "/api/session/" + sid + "/prompt", { text: "queued later", delivery: "queue", resume: false })
  const inbox = await oc("GET", "/api/session/" + sid + "/inbox")
  assert.ok(inbox.data.some((item) => item.id === queued.data.id))
  await oc("DELETE", "/api/session/" + sid + "/inbox/" + queued.data.id)
  const inbox2 = await oc("GET", "/api/session/" + sid + "/inbox")
  assert.ok(!inbox2.data.some((item) => item.id === queued.data.id))

  // 6. files API through the proxy with nested location query
  const files = await oc("GET", "/api/fs/list?location[directory]=" + encodeURIComponent(work))
  assert.ok(files.data.some((entry) => entry.path === "hello.txt"))
  const fileResponse = await fetch(base + "/studio/api/conn/local/oc/api/fs/read/hello.txt?location%5Bdirectory%5D=" + encodeURIComponent(work), { headers })
  assert.equal(fileResponse.status, 200)
  assert.match(await fileResponse.text(), /hello from workspace/)

  // 6b. VCS, worktrees, MCP and automations endpoints
  fs.appendFileSync(path.join(work, "hello.txt"), "changed\n")
  const locQuery = "?location[directory]=" + encodeURIComponent(work)
  const vcs = await oc("GET", "/api/vcs" + locQuery)
  assert.ok(vcs && typeof vcs.data === "object")
  const vcsStatus = await oc("GET", "/api/vcs/status" + locQuery)
  assert.ok(Array.isArray(vcsStatus.data) && vcsStatus.data.some((entry) => entry.file === "hello.txt"), JSON.stringify(vcsStatus).slice(0, 300))
  const vcsBranches = await oc("GET", "/api/vcs/branch" + locQuery)
  assert.ok(Array.isArray(vcsBranches.data) && vcsBranches.data.length >= 1)
  const vcsDiff = await oc("GET", "/api/vcs/diff?mode=working&context=3&location[directory]=" + encodeURIComponent(work))
  assert.ok(Array.isArray(vcsDiff.data) && vcsDiff.data.some((entry) => entry.file === "hello.txt" && /changed/.test(entry.patch || "")))
  const location = await oc("GET", "/api/location")
  const projectID = location?.project?.id
  assert.ok(projectID, "location should expose project id")
  const worktrees = await oc("GET", "/api/worktree?projectID=" + encodeURIComponent(projectID))
  const worktreeList = Array.isArray(worktrees) ? worktrees : (worktrees.data || [])
  assert.ok(Array.isArray(worktreeList) && worktreeList.some((tree) => tree.directory === work))
  const worktreeDir = path.join(root, "worktree-test")
  const createdWorktree = await oc("POST", "/api/worktree", { projectID, directory: worktreeDir, branch: vcsBranches.data[0] })
  const createdDir = createdWorktree?.directory || createdWorktree?.data?.directory || ""
  assert.ok(createdDir, "worktree create should return its directory")
  const worktrees2 = await oc("GET", "/api/worktree?projectID=" + encodeURIComponent(projectID))
  const worktreeList2 = Array.isArray(worktrees2) ? worktrees2 : (worktrees2.data || [])
  assert.ok(worktreeList2.some((tree) => tree.directory === createdDir), "created worktree should be listed")
  await oc("DELETE", "/api/worktree", { projectID, directory: createdDir, force: true })
  const mcp = await oc("GET", "/api/mcp")
  assert.ok(Array.isArray(mcp.data))
  const automations = await oc("GET", "/api/experimental/automation")
  assert.ok(Array.isArray(automations.data))

  // 7. PTY create + list
  const pty = await oc("POST", "/api/pty", { title: "Integration terminal", cwd: work })
  assert.ok(pty.data.id.startsWith("pty_"))
  const ptys = await oc("GET", "/api/pty?location[directory]=" + encodeURIComponent(work))
  assert.ok(ptys.data.some((item) => item.id === pty.data.id))
  await oc("DELETE", "/api/pty/" + pty.data.id + "?location[directory]=" + encodeURIComponent(work))

  // 8. local config endpoint reads and writes opencode.json and reloads
  const config1 = await api("/studio/api/host/opencode-config")
  assert.equal(config1.path, path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json"))
  assert.match(config1.content, /mock-model/)
  const parsedConfig = JSON.parse(config1.content)
  parsedConfig.username = "studio-tester"
  await api("/studio/api/host/opencode-config", { method: "PUT", body: { content: JSON.stringify(parsedConfig) } })
  const config2 = await api("/studio/api/host/opencode-config")
  assert.match(config2.content, /studio-tester/)
  await assert.rejects(() => api("/studio/api/host/opencode-config", { method: "PUT", body: { content: "{not json" } }), /400/)

  // 9. diagnostics never contain the per-run engine password
  const password = engine.connection().password
  const diagnostics = await api("/studio/api/host/diagnostics?format=text", { raw: true })
  const diagnosticsText = await diagnostics.text()
  assert.ok(!diagnosticsText.includes(password))
  assert.ok(diagnosticsText.includes("OpenCode Studio diagnostics"))

  // 10. session export and delete
  const exported = await oc("GET", "/api/experimental/session/" + sid + "/export")
  assert.ok(exported.data || exported, "export should return data")
  await oc("DELETE", "/api/session/" + sid)
  await waitUntil(async () => {
    try { await oc("GET", "/api/session/" + sid); return false } catch (error) { return /404/.test(String(error.message)) }
  }, 10000, "session deletion")

  const stopped = await api("/studio/api/host/stop", { method: "POST", body: {} })
  assert.equal(stopped.status.state, "stopped")
})
