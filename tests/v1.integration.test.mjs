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
import { ConnectionStore } from "../src/server/connections.mjs"
import { HostServer } from "../src/server/host-server.mjs"
import { DEFAULT_SETTINGS, mergeSettings, saveSettings } from "../src/server/settings.mjs"
import { SseParser } from "../src/shared/sse.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, "..")

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
    server.on("error", reject)
  })
}
async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try { const result = await fn(); if (result) return result } catch (error) { last = error }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error("Timed out waiting for " + label + (last ? ": " + last.message : ""))
}
function findV1() {
  for (const candidate of [process.env.OPENCODE_V1_TEST_BIN, "/root/workspace/.research/opencode-v1/opencode"].filter(Boolean)) {
    try { if (fs.statSync(candidate).isFile()) return candidate } catch { /* ignore */ }
  }
  return null
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function stopProcess(child) {
  if (!child || typeof child.kill !== "function") return
  try { child.kill("SIGTERM") } catch { /* ignore */ }
  if (typeof child.once !== "function" || child.exitCode !== null) return
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(1500)])
  if (child.exitCode === null) {
    try { child.kill("SIGKILL") } catch { /* ignore */ }
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(1000)])
  }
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
        if (waiter.predicate(event)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(event) }
      }
    })
    ;(async () => { try { while (true) { const { value, done } = await reader.read(); if (done) break; parser.push(decoder.decode(value, { stream: true })) } } catch { /* aborted */ } })()
    return response
  })
  return {
    ready, events,
    waitFor(predicate, timeoutMs = 30000) {
      const existing = [...events].reverse().find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: setTimeout(() => { waiters.delete(waiter); reject(new Error("Timed out waiting for V1 SSE event; saw: " + [...new Set(events.map((e) => e.type))].join(", "))) }, timeoutMs) }
        waiters.add(waiter)
      })
    },
    close() { controller.abort() },
  }
}

const V1_BIN = findV1()

test("Studio host adapts a real OpenCode V1 server", { timeout: 240000, skip: V1_BIN ? false : "No OpenCode V1 binary found (set OPENCODE_V1_TEST_BIN)" }, async (t) => {
  const step = (label) => { try { fs.appendFileSync("/tmp/v1steps.log", "[v1test] " + label + "\n") } catch { /* ignore */ } }
  step("start")
  const externalV1 = process.env.V1_TEST_URL || ""
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v1-integration-"))
  const work = externalV1 ? (process.env.V1_TEST_WORKDIR || "/root/workspace/.research/v1-e2e/work") : path.join(root, "work")
  if (!externalV1) ensureDir(work, 0o700)
  if (!externalV1) fs.writeFileSync(path.join(work, "hello.txt"), "hello v1 e2e\n")
  let gitAvailable = false
  if (!externalV1) {
    try {
      gitAvailable = spawnSync("git", ["init", "-q"], { cwd: work }).status === 0
      if (gitAvailable) {
        spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: work })
        spawnSync("git", ["config", "user.name", "Test"], { cwd: work })
        spawnSync("git", ["add", "."], { cwd: work })
        spawnSync("git", ["commit", "-qm", "init"], { cwd: work })
      }
    } catch { gitAvailable = false }
  }
  const mockPort = externalV1 ? 0 : await freePort()
  const v1Port = externalV1 ? new URL(externalV1).port : await freePort()
  const mock = externalV1 ? { kill() {} } : spawn(process.execPath, [path.join(HERE, "fixtures", "mock-openai.mjs"), String(mockPort)], { stdio: "ignore" })
  const env = {
    ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_SERVER_PASSWORD: "testpass",
  }
  ensureDir(env.HOME, 0o700)
  ensureDir(path.join(env.XDG_CONFIG_HOME, "opencode"), 0o700)
  writeJsonAtomic(path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json"), {
    "$schema": "https://opencode.ai/config.json",
    permission: { bash: "ask" },
    provider: {
      mock: {
        npm: "@ai-sdk/openai-compatible", name: "Mock Provider",
        options: { baseURL: "http://127.0.0.1:" + mockPort + "/v1", apiKey: "mock-key" },
        models: { "mock-model": { name: "Mock Model", tool_call: true, limit: { context: 100000, output: 8000 } } },
      },
    },
  }, 0o600)
  let v1 = { kill() {} }
  if (!externalV1) {
    const v1LogFd = fs.openSync(path.join(root, "v1.log"), "a")
    v1 = spawn(V1_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(v1Port), "--print-logs"], { cwd: work, env, stdio: ["ignore", v1LogFd, v1LogFd] })
    v1.on("error", (error) => step("v1 spawn error " + error.message))
    v1.on("exit", (code, signal) => step("v1 exit code=" + code + " signal=" + signal))
  }

  const paths = createPaths(path.join(root, "studio"))
  for (const dir of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir, paths.lanDir]) ensureDir(dir, 0o700)
  const logger = new Logger(paths, { quiet: true })
  const auth = new AuthService(paths, logger)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  const engine = {
    status: () => ({ state: "stopped", baseUrl: null, version: null, pid: null, binaryPath: null, binarySource: null, lastError: null }),
    connection: () => null,
    async start() { return this.status() }, async stop() { return this.status() }, async restart() { return this.status() },
    async install() { return {} }, async update() { return { status: this.status() } }, async checkUpdate() { return { current: null, latest: null, updateAvailable: false } }, logs: () => [],
  }
  let settings = mergeSettings(DEFAULT_SETTINGS, { engine: { autoStart: false, autoInstall: false }, host: { openBrowser: false }, lan: { enabled: false } })
  saveSettings(paths, settings)
  const connections = new ConnectionStore(paths, masterKey, engine, logger)
  const added = await connections.add({ name: "V1 server", url: externalV1 || ("http://127.0.0.1:" + v1Port), username: "opencode", password: "testpass" })
  const host = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir: path.join(root, "static"), env })
  step("host listening")
  await host.listen()
  step("host listening done")
  const base = "http://127.0.0.1:" + host.port
  const headers = { authorization: "Bearer " + auth.hostToken, "x-ocstudio-request": "1" }
  const api = async (pathname, options = {}) => {
    const response = await fetch(base + pathname, {
      method: options.method || "GET",
      headers: { ...headers, ...(options.body !== undefined ? { "content-type": "application/json" } : {}) },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = text }
    if (!response.ok) throw new Error((options.method || "GET") + " " + pathname + " -> " + response.status + " " + text.slice(0, 300))
    return json
  }
  const oc = (method, pathname, body) => api("/studio/api/conn/" + added.id + "/oc" + pathname, { method, body })
  let stream = null

  t.after(async () => {
    try { stream?.close() } catch { /* ignore */ }
    try { host.close() } catch { /* ignore */ }
    await stopProcess(v1)
    await stopProcess(mock)
    await sleep(200)
    fs.rmSync(root, { recursive: true, force: true })
  })

  if (!externalV1) {
    step("waiting mock")
    await waitUntil(async () => { try { return (await fetch("http://127.0.0.1:" + mockPort + "/v1/models")).ok } catch { return false } }, 10000, "mock provider")
    step("mock ready")
  }
  step("v1 port " + v1Port)
  await waitUntil(async () => {
    try {
      step("health fetch")
      const response = await fetch((externalV1 || ("http://127.0.0.1:" + v1Port)) + "/global/health", { headers: { authorization: "Basic " + Buffer.from("opencode:testpass").toString("base64") }, signal: AbortSignal.timeout(4000) })
      step("health status " + response.status)
      return response.ok
    } catch (error) { step("health error " + (error?.message || error) + " cause=" + (error?.cause?.code || error?.cause?.message || "")); return false }
  }, 45000, "V1 server startup")
  step("v1 ready")

  step("location")
  // First proxied request lazily detects the API generation and saves it.
  const location = await waitUntil(async () => {
    try {
      const result = await oc("GET", "/api/location")
      return result?.directory ? result : null
    } catch { return null }
  }, 30000, "V1 location through adapter")
  assert.equal(location.directory, work)
  const detected = connections.list().find((item) => item.id === added.id)
  assert.equal(detected.api, "v1")
  const badBody = await fetch(base + "/studio/api/conn/" + added.id + "/oc/api/session", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: "null",
  })
  assert.equal(badBody.status, 400)
  const tooLarge = await fetch(base + "/studio/api/conn/" + added.id + "/oc/api/session", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(17 * 1024 * 1024) }),
  })
  assert.equal(tooLarge.status, 413)
  assert.equal((await tooLarge.json()).error.code, "payload_too_large")
  step("models")

  const models = await waitUntil(async () => {
    const result = await oc("GET", "/api/model")
    const list = result?.data || []
    return list.some((model) => model.providerID === "mock" && model.id === "mock-model") ? list : null
  }, 30000, "V1 model catalog")
  assert.ok(models.length >= 1)
  step("catalogs")
  const defaultModel = await oc("GET", "/api/model/default")
  assert.ok(defaultModel.data.providerID)
  const agents = await oc("GET", "/api/agent")
  assert.ok(agents.data.some((agent) => agent.id === "build" && agent.mode === "primary"))
  const commands = await oc("GET", "/api/command")
  assert.ok(Array.isArray(commands.data))
  const integrations = await oc("GET", "/api/integration")
  assert.ok(integrations.data.some((item) => item.id === "mock" && item.methods.some((method) => method.type === "key")))
  const credentials = await oc("GET", "/api/credential")
  assert.ok(credentials.data.some((item) => item.integrationID === "mock"))

  step("sse")
  stream = openEvents(base + "/studio/api/conn/" + added.id + "/oc/api/event", { ...headers, accept: "text/event-stream" })
  await stream.ready
  await stream.waitFor((event) => event.type === "server.connected", 15000)
  step("create")

  const created = await oc("POST", "/api/session", { title: "V1 integration", location: { directory: work }, model: { providerID: "mock", id: "mock-model" }, agent: "build" })
  const sid = created.data.id
  assert.ok(sid.startsWith("ses_"))
  assert.equal(created.data.location.directory, work)

  step("prompt1")
  let completions = stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "Say hello" })
  step("prompt1 sent")
  await waitUntil(() => stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length > completions, 45000, "V1 first execution")
  const firstEvents = stream.events.filter((event) => event.data?.sessionID === sid)
  assert.ok(firstEvents.some((event) => event.type === "session.execution.started"), "expected execution.started")
  assert.ok(firstEvents.some((event) => event.type === "session.text.delta"), "expected translated text deltas: " + [...new Set(firstEvents.map((e) => e.type))].join(","))
  const listing = await oc("GET", "/api/session/" + sid + "/message?limit=20")
  const assistant = listing.data.find((message) => message.type === "assistant")
  assert.ok(assistant, JSON.stringify(listing).slice(0, 500))
  assert.match(assistant.content.map((part) => part.text || "").join(""), /Hello from mock!/)
  assert.ok(listing.data.some((message) => message.type === "user" && /Say hello/.test(message.text || "")))

  // Bash tool with a permission prompt
  completions = stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "please run echo" })
  const asked = await stream.waitFor((event) => event.type === "permission.asked" && event.data?.sessionID === sid, 30000)
  assert.equal(asked.data.action, "bash")
  const pending = await oc("GET", "/api/session/" + sid + "/permission")
  assert.ok(pending.data.some((item) => item.id === asked.data.id))
  const globalPending = await oc("GET", "/api/permission/request")
  assert.ok(globalPending.data.some((item) => item.id === asked.data.id))
  await oc("POST", "/api/session/" + sid + "/permission/" + asked.data.id + "/reply", { decision: "once", message: null })
  await stream.waitFor((event) => event.type === "permission.replied" && event.data?.sessionID === sid, 15000)
  await waitUntil(() => stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length > completions, 45000, "V1 bash execution")
  const listing2 = await oc("GET", "/api/session/" + sid + "/message?limit=40")
  const bashPart = listing2.data.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((part) => part.type === "tool" && (part.name === "bash" || part.name === "shell"))
  assert.ok(bashPart, "expected bash tool part")
  assert.equal(bashPart.state.status, "completed")
  assert.match(bashPart.state.content.map((item) => item.text || "").join(""), /mock-hello/)
  const texts2 = listing2.data.filter((message) => message.type === "assistant").flatMap((message) => (message.content || []).filter((part) => part.type === "text").map((part) => part.text)).join("\n")
  assert.match(texts2, /Done with tool/)

  // Questions arrive as forms, replies go back as question answers
  completions = stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length
  await oc("POST", "/api/session/" + sid + "/prompt", { text: "ask me something" })
  const formEvent = await stream.waitFor((event) => event.type === "form.created" && event.data?.form?.sessionID === sid, 30000)
  const forms = await oc("GET", "/api/session/" + sid + "/form")
  assert.ok(forms.data.some((form) => form.id === formEvent.data.form.id))
  const fields = formEvent.data.form.fields
  assert.equal(fields[0].key, "q0")
  assert.ok(fields[0].options.some((option) => option.value === "Blue"))
  await oc("POST", "/api/session/" + sid + "/form/" + formEvent.data.form.id + "/reply", { answer: { q0: "Blue" } })
  await stream.waitFor((event) => event.type === "form.replied" && event.data?.sessionID === sid, 15000)
  await waitUntil(() => stream.events.filter((event) => event.type === "session.execution.succeeded" && event.data?.sessionID === sid).length > completions, 45000, "V1 question execution")

  // Files and VCS through the adapter
  const files = await oc("GET", "/api/fs/list?location[directory]=" + encodeURIComponent(work))
  assert.ok(files.data.some((entry) => entry.path === "hello.txt"))
  const fileResponse = await fetch(base + "/studio/api/conn/" + added.id + "/oc/api/fs/read/hello.txt?location%5Bdirectory%5D=" + encodeURIComponent(work), { headers })
  assert.equal(fileResponse.status, 200)
  assert.match(await fileResponse.text(), /hello v1 e2e/)
  const vcs = await oc("GET", "/api/vcs")
  assert.ok(vcs.data && typeof vcs.data === "object")
  if (gitAvailable) assert.ok(vcs.data.branch.current)
  const vcsStatus = await oc("GET", "/api/vcs/status")
  assert.ok(Array.isArray(vcsStatus.data))

  // Unsupported V2-only actions fail explicitly instead of silently hitting the V1 SPA fallback.
  let unsupportedStatus = 0
  try { await oc("GET", "/api/pty") } catch (error) { unsupportedStatus = / 501 /.test(error.message) ? 501 : / 200 /.test(error.message) ? 200 : 500 }
  assert.equal(unsupportedStatus, 501)

  // Session export and delete
  const exported = await oc("GET", "/api/experimental/session/" + sid + "/export")
  assert.ok(exported.data.session.id === sid)
  await oc("DELETE", "/api/session/" + sid)
  await waitUntil(async () => {
    try { await oc("GET", "/api/session/" + sid); return false } catch (error) { return /404/.test(error.message) }
  }, 10000, "V1 session deletion")
})
