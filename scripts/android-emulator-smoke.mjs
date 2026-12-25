#!/usr/bin/env node
// End-to-end smoke test for the Android app running on a real emulator/device.
// Installs the APK, waits for the embedded PRoot + Node + Studio host, verifies the
// loopback HTTP API and, for debuggable test builds, inspects the live WebView DOM via CDP.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

const PKG = "io.github.cfyz1297.opencodestudio"
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..")
const apk = path.resolve(process.argv[2] || path.join(ROOT, "release", "opencode-studio-0.1.0-android-x86_64.apk"))
const timeoutMs = Number(process.env.EMULATOR_TIMEOUT_MS || 300000)
const screenshotPath = process.env.EMULATOR_SCREENSHOT || ""
const ADB = process.env.ADB || "adb"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log("[emulator]", ...args)

function adb(args, options = {}) {
  return spawnSync(ADB, args, { encoding: options.encoding === "buffer" ? undefined : "utf8", timeout: options.timeout || 60000, maxBuffer: options.maxBuffer || 64 * 1024 * 1024 })
}
function adbOk(args, options = {}) {
  const result = adb(args, options)
  if (result.error) throw new Error("adb " + args.join(" ") + ": " + result.error.message)
  if (result.status !== 0) throw new Error("adb " + args.join(" ") + " exited " + result.status + ": " + String(result.stderr || result.stdout || "").trim())
  return options.encoding === "buffer" ? result.stdout : String(result.stdout || "").trim()
}
function adbTry(args, options = {}) {
  const result = adb(args, options)
  return result.status === 0 ? (options.encoding === "buffer" ? result.stdout : String(result.stdout || "").trim()) : ""
}
async function waitFor(fn, timeout, label, interval = 2000) {
  const deadline = Date.now() + timeout
  let lastError = null
  let lastLog = 0
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) { lastError = error }
    if (Date.now() - lastLog > 10000) { lastLog = Date.now(); log("waiting for " + label + (lastError ? " (" + lastError.message + ")" : "")) }
    await sleep(interval)
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + lastError.message : ""))
}
function readPrefs() {
  const xml = adbTry(["shell", "run-as", PKG, "cat", "shared_prefs/studio.xml"])
  return {
    status: (/<string name="status">([^<]*)</.exec(xml) || [])[1] || "",
    port: Number((/<int name="port" value="(\d+)"/.exec(xml) || [])[1] || 0),
    error: (/<string name="errorSummary">([^<]*)</.exec(xml) || [])[1] || "",
    xml,
  }
}
function readRuntime() {
  const json = adbTry(["shell", "run-as", PKG, "cat", "files/studio-home/.local/share/opencode-studio/runtime.json"])
  if (!json) return null
  try { return JSON.parse(json) } catch { return null }
}
async function fetchJson(url, timeout = 3000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
  if (!response.ok) throw new Error("HTTP " + response.status + " " + url)
  return response.json()
}
async function cdpEvaluate(wsUrl, expression) {
  return await new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") { reject(new Error("Node 22+ WebSocket is required")); return }
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error("CDP timeout")) }, 8000)
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }))
    })
    ws.addEventListener("message", (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      try { ws.close() } catch {}
      if (message.error) { reject(new Error("CDP error: " + (message.error.message || JSON.stringify(message.error)))); return }
      if (message.result?.exceptionDetails) { reject(new Error("CDP exception: " + (message.result.exceptionDetails.text || "unknown"))); return }
      resolve(message.result?.result?.value)
    })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP websocket error")) })
  })
}
async function waitForWebView(deadline) {
  const pid = await waitFor(() => adbTry(["shell", "pidof", PKG]), 30000, "app process")
  adbTry(["forward", "tcp:9222", "localabstract:webview_devtools_remote_" + pid.split(/\s+/)[0]])
  const targets = await waitFor(async () => {
    const list = await fetchJson("http://localhost:9222/json")
    const pages = Array.isArray(list) ? list.filter((item) => item.type === "page" && (item.webSocketDebuggerUrl || item.id)) : []
    return pages.length ? pages : null
  }, Math.max(30000, deadline - Date.now()), "WebView devtools page")
  const page = targets[0]
  const url = new URL(page.webSocketDebuggerUrl || ("ws://127.0.0.1:9222/devtools/page/" + encodeURIComponent(page.id || "1")))
  url.hostname = "127.0.0.1"
  url.port = "9222"
  return await waitFor(async () => {
    const value = await cdpEvaluate(url.toString(), "JSON.stringify({ ready: document.readyState, href: location.href, title: document.title, text: (document.body ? document.body.innerText : '').slice(0, 4000), root: document.querySelector('#root') ? document.querySelector('#root').children.length : 0 })")
    const state = JSON.parse(value || "{}")
    if (state.root > 0 && /OpenCode Studio|Chats|New chat|Welcome|OpenCode/.test(state.text || "")) return state
    return null
  }, Math.max(30000, deadline - Date.now()), "WebView UI", 2500)
}
async function diagnostics() {
  const prefs = adbTry(["shell", "run-as", PKG, "cat", "shared_prefs/studio.xml"])
  const runtime = adbTry(["shell", "run-as", PKG, "cat", "files/studio-home/.local/share/opencode-studio/runtime.json"])
  const hostLog = adbTry(["shell", "run-as", PKG, "cat", "files/studio-host.log"])
  console.error("[emulator] prefs:\n" + prefs.slice(0, 1500))
  console.error("[emulator] runtime:\n" + runtime.slice(0, 800))
  console.error("[emulator] studio-host.log (tail):\n" + hostLog.split(/\r?\n/).slice(-80).join("\n"))
}

async function main() {
  if (!fs.existsSync(apk)) throw new Error("APK not found: " + apk)
  log("APK", apk)
  adbOk(["wait-for-device"])
  await waitFor(() => adbTry(["shell", "getprop", "sys.boot_completed"]) === "1", 180000, "emulator boot", 1500)
  adbTry(["shell", "input", "keyevent", "224"])
  adbTry(["shell", "wm", "dismiss-keyguard"])
  log("installing APK")
  const install = adbOk(["install", "-r", "-t", apk], { timeout: 300000 })
  if (!/Success/i.test(install)) throw new Error("adb install failed: " + install)
  adbTry(["shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS"])
  log("launching", PKG)
  const started = adbOk(["shell", "am", "start", "-W", "-n", PKG + "/.MainActivity"], { timeout: 60000 })
  log(started.split(/\r?\n/).slice(0, 5).join(" | "))
  const deadline = Date.now() + timeoutMs
  let port = 0
  let forwardedPort = 0
  let health = null
  let lastStatus = ""
  let lastError = ""
  while (Date.now() < deadline) {
    const prefs = readPrefs()
    const runtime = readRuntime()
    port = Number(runtime?.port || 0) || prefs.port || port
    if (prefs.status && prefs.status !== lastStatus) { lastStatus = prefs.status; log("status:", prefs.status, "port:", port || "?") }
    if (prefs.error && prefs.error !== lastError) { lastError = prefs.error; log("app error:", prefs.error) }
    if (prefs.status === "error") break
    if (port) {
      try {
        if (forwardedPort !== port) { adbTry(["forward", "--remove", "tcp:18080"]); adbTry(["forward", "tcp:18080", "tcp:" + port]); forwardedPort = port }
        const body = await fetchJson("http://127.0.0.1:18080/studio/api/health", 2500)
        if (body?.ok === true && body?.app === "opencode-studio") { health = body; break }
      } catch { /* host is still starting */ }
    }
    await sleep(2000)
  }
  if (!health) throw new Error("Studio host did not become healthy (status=" + lastStatus + ", port=" + port + ", error=" + lastError + ")")
  log("host health:", JSON.stringify(health))
  const index = await fetch("http://127.0.0.1:18080/", { signal: AbortSignal.timeout(5000) })
  const html = await index.text()
  if (index.status !== 200 || !/<div[^>]+id=["']root["']/.test(html)) throw new Error("Studio web UI index did not load (HTTP " + index.status + ")")
  log("web UI index served, bytes:", html.length)
  const state = await waitForWebView(deadline)
  log("WebView:", JSON.stringify({ url: state.href, title: state.title, ready: state.ready, root: state.root }))
  if (/Could not start OpenCode Studio|Не удалось запустить/i.test(state.text || "")) throw new Error("App shows startup error screen")
  if (screenshotPath) {
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true })
    const png = adbOk(["exec-out", "screencap", "-p"], { encoding: "buffer", timeout: 30000 })
    fs.writeFileSync(screenshotPath, png)
    log("screenshot:", screenshotPath, png.length, "bytes")
  }
  const xml = adbTry(["shell", "uiautomator", "dump", "/sdcard/opencode-studio-window.xml"])
  if (xml) {
    const hierarchy = adbTry(["exec-out", "cat", "/sdcard/opencode-studio-window.xml"])
    if (hierarchy) log("uiautomator hierarchy bytes:", hierarchy.length)
  }
  log("SUCCESS")
}

let failed = null
try { await main() } catch (error) { failed = error; console.error("[emulator] FAILED:", error.stack || error.message || error) }
if (failed) { try { await diagnostics() } catch { /* best effort */ } }
try { adbTry(["shell", "am", "force-stop", PKG]) } catch { /* ignore */ }
for (const port of ["18080", "9222", "9223"]) adbTry(["forward", "--remove", "tcp:" + port])
process.exit(failed ? 1 : 0)
