// Compatibility layer that lets the Studio's V2.6-shaped client talk to an OpenCode 1.x (V1) server.
// V1 is only reached for connections explicitly detected or forced as "v1"; the local engine is always V2.
import crypto from "node:crypto"
import path from "node:path"
import { readBody, sendError, sendJson } from "./http-util.mjs"
import { redactText } from "../shared/redact.mjs"
import { SseParser } from "../shared/sse.mjs"
import { readTextLimited } from "./http-client.mjs"

const stateByBase = new Map()
const MAX_RESPONSE = 32 * 1024 * 1024

function baseState(baseUrl) {
  let state = stateByBase.get(baseUrl)
  if (!state) {
    state = { sessions: new Map() }
    stateByBase.set(baseUrl, state)
  }
  return state
}

class V1Error extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function authHeaders(target, extra = {}) {
  return {
    accept: "application/json",
    "user-agent": "opencode-studio",
    ...(target.authHeader ? { authorization: target.authHeader } : {}),
    ...extra,
  }
}

export async function v1Fetch(target, pathname, { method = "GET", body, timeoutMs = 30000, headers = {}, maxBytes = MAX_RESPONSE } = {}) {
  const url = target.baseUrl.replace(/\/+$/, "") + pathname
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method,
      headers: authHeaders(target, { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      redirect: "manual",
    })
    let text
    try {
      text = await readTextLimited(response, maxBytes)
    } catch (error) {
      if (error?.code === "response_too_large") throw new V1Error(502, "response_too_large", "OpenCode response is too large")
      throw error
    }
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* keep text */ }
    if (!response.ok) {
      const message = json?.data?.message || json?.message || json?.error?.message || text.slice(0, 300) || ("OpenCode returned HTTP " + response.status)
      throw new V1Error(response.status, "upstream_error", message)
    }
    // The V1 web UI falls through to text/html for unknown routes. Never treat that as successful JSON.
    if (text && json === null && /^\s*</.test(text)) throw new V1Error(404, "route_not_found", "The V1 server does not expose this route")
    return { status: response.status, json, text }
  } catch (error) {
    if (error instanceof V1Error) throw error
    if (error?.name === "AbortError") throw new V1Error(504, "upstream_timeout", "OpenCode did not answer in time")
    throw new V1Error(502, "upstream_unreachable", redactText("Cannot reach OpenCode V1 server: " + (error?.message || "network error")))
  } finally {
    clearTimeout(timer)
  }
}

function sendV1Error(res, error) {
  if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
  if (error instanceof V1Error) {
    if (error.status === 401) {
      sendJson(res, 401, { _tag: "UnauthorizedError", message: "OpenCode rejected the stored credentials" })
      return
    }
    sendError(res, error.status >= 400 && error.status < 600 ? error.status : 502, error.code || "upstream_error", error.message)
    return
  }
  if (error && typeof error.status === "number" && error.status >= 400 && error.status < 500 && typeof error.code === "string") {
    sendError(res, error.status, error.code, error.message)
    return
  }
  sendError(res, 502, "upstream_error", redactText(error?.message || "OpenCode V1 request failed"))
}

function mapError(error) {
  if (!error) return { type: "error", message: "Unknown error" }
  if (typeof error === "string") return { type: "error", message: error }
  const message = error.message || error.data?.message || error.error?.message || error.data?.error || JSON.stringify(error)
  return { type: error.name || error.type || "error", ...(message ? { message: String(message) } : {}) }
}

// ---------- shape conversion (V1 -> the V2.6 shapes the Studio client consumes) ----------

function mapSession(raw, fallbackDirectory = "") {
  const s = raw?.info || raw || {}
  const directory = s.directory || s.location?.directory || fallbackDirectory || ""
  return {
    ...s,
    id: s.id,
    projectID: s.projectID || s.project?.id || "",
    title: s.title || "",
    location: s.location || { directory },
    parentID: s.parentID || undefined,
    time: s.time || { created: Date.now(), updated: Date.now() },
  }
}

function mapContentOutput(output) {
  if (output === undefined || output === null) return []
  if (Array.isArray(output)) {
    return output.map((item) => typeof item === "string" ? { type: "text", text: item } : (item && typeof item === "object" ? item : { type: "text", text: String(item) }))
  }
  if (typeof output === "string") return [{ type: "text", text: output }]
  if (typeof output === "object") {
    if (typeof output.output === "string") return [{ type: "text", text: output.output }]
    if (typeof output.content === "string") return [{ type: "text", text: output.content }]
    return [{ type: "text", text: JSON.stringify(output, null, 2) }]
  }
  return [{ type: "text", text: String(output) }]
}

function mapToolState(part) {
  const state = part.state || {}
  const status = state.status === "completed" ? "completed" : state.status === "error" ? "error" : "running"
  const mapped = {
    status,
    input: state.input === undefined ? {} : state.input,
    metadata: state.metadata && typeof state.metadata === "object" ? state.metadata : {},
    ...(state.title ? { title: state.title } : {}),
    ...(state.time ? { time: state.time } : {}),
  }
  const content = mapContentOutput(state.output)
  if (content.length) mapped.content = content
  if (state.error) mapped.error = mapError(state.error)
  return mapped
}

function mapToolPart(part, messageInfo) {
  const state = part.state || {}
  const start = state.time?.start || messageInfo?.time?.created
  const end = state.time?.end
  return {
    type: "tool",
    id: part.callID || part.id || part.tool,
    name: part.tool || part.name || "tool",
    executed: true,
    native: {},
    state: mapToolState(part),
    time: { ...(start ? { created: start } : {}), ...(end ? { completed: end } : {}) },
  }
}

function mapMessage(raw, fallbackSessionID = "") {
  const info = raw?.info || {}
  const parts = Array.isArray(raw?.parts) ? raw.parts : []
  const sessionID = info.sessionID || fallbackSessionID
  const created = info.time?.created || 0
  if (info.role === "user") {
    const text = parts.filter((part) => part.type === "text").map((part) => part.text || "").join("\n\n")
    const files = parts.filter((part) => part.type === "file").map((part) => ({
      name: part.filename || part.name || "file",
      mime: part.mime || "",
      uri: part.url,
      ...(typeof part.url === "string" && part.url.startsWith("data:") ? { data: part.url } : {}),
    }))
    return {
      id: info.id, sessionID, type: "user", text, ...(files.length ? { files } : {}),
      time: { created }, agent: info.agent,
      model: info.model ? { providerID: info.model.providerID, id: info.model.modelID || info.model.id } : undefined,
      payload: { text }, delivery: "steer",
    }
  }
  const content = []
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text) content.push({ type: "text", text: part.text, ...(part.time ? { time: { created: part.time.start, completed: part.time.end } } : {}) })
    } else if (part.type === "reasoning") {
      content.push({ type: "reasoning", text: part.text || "", time: { created: part.time?.start, completed: part.time?.end } })
    } else if (part.type === "tool") {
      content.push(mapToolPart(part, info))
    } else if (part.type === "file") {
      if (part.mime?.startsWith("image/") && part.url) content.push({ type: "image", uri: part.url, name: part.filename })
    }
  }
  return {
    id: info.id, sessionID, type: "assistant", time: { created, ...(info.time?.completed ? { completed: info.time.completed } : {}) },
    agent: info.agent || info.mode || "build",
    model: { providerID: info.providerID || "", id: info.modelID || "" },
    content,
    ...(info.finish ? { finish: info.finish } : {}),
    ...(info.cost !== undefined ? { cost: info.cost } : {}),
    ...(info.tokens ? { tokens: info.tokens } : {}),
    ...(info.error ? { error: mapError(info.error) } : {}),
  }
}

function mapPermission(raw) {
  if (!raw || typeof raw !== "object") return null
  const source = raw.permission && typeof raw.permission === "object" ? { ...raw, ...raw.permission } : raw
  const id = String(source.id || raw.id || "")
  const sessionID = String(source.sessionID || raw.sessionID || "")
  if (!id || !sessionID) return null
  const patterns = source.patterns ?? source.resources ?? raw.patterns ?? raw.resources ?? (typeof source.pattern === "string" ? [source.pattern] : [])
  const resources = Array.isArray(patterns) ? patterns.filter((item) => typeof item === "string") : []
  const action = source.permission || source.action || source.type || source.title || "permission"
  const metadata = source.metadata && typeof source.metadata === "object" ? source.metadata : (raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {})
  const message = source.message || raw.message
  return {
    id, sessionID, action: String(action), resources: resources.length ? resources : (source.title ? [String(source.title)] : []),
    metadata, ...(message ? { message: String(message) } : {}),
  }
}

function mapQuestionToForm(question, fallbackSessionID = "") {
  const raw = question?.question || question || {}
  const id = String(raw.id || "")
  const sessionID = String(raw.sessionID || fallbackSessionID || "")
  const questions = Array.isArray(raw.questions) ? raw.questions : []
  const fields = questions.map((item, index) => {
    const options = Array.isArray(item.options) ? item.options.filter((option) => option && typeof option.label === "string").map((option) => ({
      value: option.label, label: option.label, ...(option.description ? { description: String(option.description) } : {}),
    })) : []
    return {
      key: "q" + index,
      type: item.multiple ? "multiselect" : "string",
      title: item.header || ("Question " + (index + 1)),
      description: item.question || "",
      required: true,
      options,
      custom: true,
    }
  })
  return { id, sessionID, title: "Questions", fields, metadata: { kind: "question" } }
}

function questionAnswerToV1(answer) {
  const source = answer && typeof answer === "object" ? answer : {}
  const keys = Object.keys(source).filter((key) => /^q\d+$/.test(key)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  if (keys.length === 0) return Object.values(source).map((value) => Array.isArray(value) ? value.map(String) : (value === undefined || value === null ? [] : [String(value)]))
  return keys.map((key) => {
    const value = source[key]
    if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null).map(String)
    if (value === undefined || value === null) return []
    if (typeof value === "boolean") return value ? ["Yes"] : ["No"]
    return [String(value)]
  })
}

function mapModelList(catalog) {
  const out = []
  const all = Array.isArray(catalog?.all) ? catalog.all : []
  for (const provider of all) {
    const models = provider?.models && typeof provider.models === "object" ? provider.models : {}
    for (const [modelID, model] of Object.entries(models)) {
      if (!model || typeof model !== "object") continue
      const variants = model.variants && typeof model.variants === "object"
        ? Object.entries(model.variants).map(([id, value]) => ({ id, ...(value && typeof value === "object" ? value : {}) }))
        : []
      const capabilities = model.capabilities || {}
      out.push({
        providerID: provider.id,
        id: modelID,
        modelID,
        name: model.name || modelID,
        enabled: true,
        type: "chat",
        capabilities,
        limit: model.limit || { context: 0, output: 0 },
        cost: model.cost || { input: 0, output: 0 },
        variants,
        ...(model.status ? { status: model.status } : {}),
        ...(model.reasoning !== undefined ? { reasoning: Boolean(model.reasoning) } : {}),
        ...(model.tool_call !== undefined ? { toolCall: Boolean(model.tool_call) } : {}),
      })
    }
  }
  return out
}

function defaultModelFromCatalog(catalog, models) {
  const defaults = catalog?.default && typeof catalog.default === "object" ? catalog.default : {}
  const connected = Array.isArray(catalog?.connected) ? catalog.connected : []
  for (const providerID of connected) {
    const modelID = defaults[providerID]
    if (modelID && models.some((model) => model.providerID === providerID && model.id === modelID)) return models.find((model) => model.providerID === providerID && model.id === modelID)
  }
  for (const [providerID, modelID] of Object.entries(defaults)) {
    const found = models.find((model) => model.providerID === providerID && model.id === modelID)
    if (found) return found
  }
  return models[0] || null
}

// ---------- live V1 event -> V2.6 event translation ----------

function makeStreamContext() {
  return {
    streamId: crypto.randomUUID(), seq: 0, busy: new Map(), messages: new Map(), parts: new Map(), tools: new Map(),
    permissions: new Set(), messageSessions: new Map(), endedSteps: new Set(),
  }
}

function v2Event(type, data, created = Date.now()) {
  return { id: "evt_v1_" + crypto.randomBytes(6).toString("hex"), created, type, data }
}

function normalizeV1Envelope(raw) {
  const payload = raw?.payload && typeof raw.payload === "object" && raw.payload.type ? raw.payload : raw
  if (!payload || typeof payload !== "object" || typeof payload.type !== "string") return null
  return { type: payload.type, properties: payload.properties && typeof payload.properties === "object" ? payload.properties : {} }
}

function messageMeta(ctx, messageID, patch = {}) {
  let meta = ctx.messages.get(messageID)
  if (!meta) { meta = { started: false, ended: false, textCount: 0, reasoningCount: 0, created: Date.now() }; ctx.messages.set(messageID, meta) }
  Object.assign(meta, patch)
  return meta
}

function emitPartEvent(ctx, rawPart, deltaHint, out) {
  const part = rawPart
  const messageID = part.messageID
  const sessionID = part.sessionID || ctx.messageSessions.get(messageID)
  if (!messageID || !sessionID) return
  const created = Date.now()
  const meta = messageMeta(ctx, messageID)
  if (part.type === "text" || part.type === "reasoning") {
    const type = part.type
    const key = messageID + ":" + type + ":" + (part.id || part.text?.slice(0, 16))
    let info = ctx.parts.get(key)
    if (!info) {
      info = { ordinal: type === "text" ? meta.textCount++ : meta.reasoningCount++, length: 0, started: false, ended: false }
      ctx.parts.set(key, info)
      const prefix = type === "text" ? "session.text" : "session.reasoning"
      out.push(v2Event(prefix + ".started", { sessionID, assistantMessageID: messageID, ordinal: info.ordinal }, created))
      info.started = true
    }
    const text = typeof part.text === "string" ? part.text : ""
    const prefix = type === "text" ? "session.text" : "session.reasoning"
    if (info.ended) return
    if (text.length > info.length) {
      let delta
      if (typeof deltaHint === "string" && deltaHint.length > 0) {
        delta = deltaHint
        // Trust the accumulated part text when the hint does not match it.
        if (!text.endsWith(deltaHint)) delta = text.slice(info.length)
      } else {
        delta = text.slice(info.length)
      }
      out.push(v2Event(prefix + ".delta", { sessionID, assistantMessageID: messageID, ordinal: info.ordinal, delta }, created))
      info.length += delta.length
      if (info.length < text.length) info.length = text.length
    } else if (text.length < info.length) {
      // A rewritten part (rare) – restart this part in the client projection.
      info.length = 0
      info.started = true
      out.push(v2Event(prefix + ".started", { sessionID, assistantMessageID: messageID, ordinal: info.ordinal }, created))
      if (text) out.push(v2Event(prefix + ".delta", { sessionID, assistantMessageID: messageID, ordinal: info.ordinal, delta: text }, created))
      info.length = text.length
    }
    if (part.time?.end && !info.ended) {
      info.ended = true
      out.push(v2Event(prefix + ".ended", { sessionID, assistantMessageID: messageID, ordinal: info.ordinal, text, native: {} }, created))
      if (type === "reasoning") {
        // Ended event already marks completion in the projection.
      }
    }
    return
  }
  if (part.type === "tool") {
    const id = part.callID || part.id || part.tool
    const name = part.tool || part.name || "tool"
    const state = part.state || {}
    const status = state.status || "pending"
    let entry = ctx.tools.get(messageID + ":" + id)
    if (!entry) {
      entry = { phase: "new", lastStatus: null, input: undefined }
      ctx.tools.set(messageID + ":" + id, entry)
      out.push(v2Event("session.tool.input.started", { sessionID, assistantMessageID: messageID, id, name }, created))
      out.push(v2Event("session.tool.input.ended", { sessionID, assistantMessageID: messageID, id, text: state.input !== undefined ? JSON.stringify(state.input) : "" }, created))
    }
    const ensureCalled = () => {
      if (entry.phase === "new") {
        entry.phase = "called"
        entry.input = state.input
        out.push(v2Event("session.tool.called", { sessionID, assistantMessageID: messageID, id, name, input: state.input === undefined ? {} : state.input, executed: true, native: {} }, created))
      }
    }
    if (status === "completed") {
      ensureCalled()
      if (entry.phase !== "done") {
        entry.phase = "done"
        out.push(v2Event("session.tool.success", {
          sessionID, assistantMessageID: messageID, id, executed: true, native: {},
          content: mapContentOutput(state.output),
          metadata: state.metadata && typeof state.metadata === "object" ? state.metadata : {},
        }, created))
      }
    } else if (status === "error") {
      ensureCalled()
      if (entry.phase !== "done") {
        entry.phase = "done"
        out.push(v2Event("session.tool.failed", {
          sessionID, assistantMessageID: messageID, id, executed: true, native: {},
          error: mapError(state.error), content: mapContentOutput(state.output),
          metadata: state.metadata && typeof state.metadata === "object" ? state.metadata : {},
        }, created))
      }
    } else {
      ensureCalled()
    }
    if (!entry.lastStatus) entry.lastStatus = status
  }
}

export function translateV1Event(raw, ctx) {
  const envelope = normalizeV1Envelope(raw)
  if (!envelope) return []
  const { type, properties: props } = envelope
  const out = []
  const created = Date.now()
  switch (type) {
    case "session.status": {
      const sessionID = props.sessionID
      const status = props.status?.type || props.status
      if (!sessionID) break
      if (status === "idle") {
        out.push(v2Event("session.execution.succeeded", { sessionID }, created))
        ctx.busy.set(sessionID, false)
      } else {
        ctx.busy.set(sessionID, true)
        out.push(v2Event("session.execution.started", { sessionID }, created))
        if (status === "retry") {
          const retry = props.status?.attempt !== undefined ? props.status : null
          if (retry) out.push(v2Event("session.retry.scheduled", { sessionID, attempt: retry.attempt, at: retry.next || created, error: { message: retry.message || "Retrying" } }, created))
        }
      }
      break
    }
    case "session.idle": {
      const sessionID = props.sessionID
      if (!sessionID) break
      ctx.busy.set(sessionID, false)
      out.push(v2Event("session.execution.succeeded", { sessionID }, created))
      break
    }
    case "session.error": {
      const sessionID = props.sessionID
      if (!sessionID) break
      ctx.busy.set(sessionID, false)
      out.push(v2Event("session.execution.failed", { sessionID, error: mapError(props.error) }, created))
      break
    }
    case "session.created": {
      const info = props.info || props
      if (info?.id) out.push(v2Event("session.created", { sessionID: info.id }, created))
      break
    }
    case "session.updated": {
      const info = props.info || props
      if (!info?.id) break
      if (info.title !== undefined) out.push(v2Event("session.renamed", { sessionID: info.id, title: info.title }, created))
      if (info.time?.archived) out.push(v2Event("session.archived", { sessionID: info.id, archived: info.time.archived }, created))
      break
    }
    case "session.deleted": {
      const info = props.info || props
      if (info?.id) out.push(v2Event("session.deleted", { sessionID: info.id }, created))
      break
    }
    case "message.updated": {
      const info = props.info
      if (!info?.id || !info.sessionID) break
      ctx.messageSessions.set(info.id, info.sessionID)
      if (info.role === "user") break
      const meta = messageMeta(ctx, info.id)
      if (!meta.started) {
        meta.started = true
        meta.created = info.time?.created || created
        out.push(v2Event("session.step.started", {
          sessionID: info.sessionID, assistantMessageID: info.id, agent: info.agent || info.mode || "build",
          model: info.providerID || info.modelID ? { providerID: info.providerID || "", id: info.modelID || "" } : undefined,
          started: meta.created,
        }, created))
      }
      const ended = Boolean(info.time?.completed || info.error || info.finish)
      if (ended && !meta.ended) {
        meta.ended = true
        out.push(v2Event("session.step.ended", {
          sessionID: info.sessionID, assistantMessageID: info.id,
          finish: info.error ? "error" : (info.finish || "stop"), rawFinish: info.finish || (info.error ? "error" : "stop"),
          ...(info.cost !== undefined ? { cost: info.cost } : {}),
          ...(info.tokens ? { tokens: info.tokens } : {}),
          native: {},
        }, created))
        if (info.error) out.push(v2Event("session.execution.failed", { sessionID: info.sessionID, error: mapError(info.error) }, created))
      }
      break
    }
    case "message.part.updated": {
      const part = props.part
      if (!part) break
      if (part.messageID && part.sessionID) ctx.messageSessions.set(part.messageID, part.sessionID)
      emitPartEvent(ctx, part, typeof props.delta === "string" ? props.delta : undefined, out)
      break
    }
    case "message.removed": {
      const sessionID = props.sessionID || ctx.messageSessions.get(props.messageID)
      if (sessionID) out.push(v2Event("session.execution.succeeded", { sessionID }, created))
      break
    }
    case "permission.asked":
    case "permission.updated":
    case "permission.v2.asked": {
      const mapped = mapPermission(props)
      if (!mapped || ctx.permissions.has(mapped.id)) break
      ctx.permissions.add(mapped.id)
      out.push(v2Event("permission.asked", mapped, created))
      break
    }
    case "permission.replied":
    case "permission.v2.replied": {
      const requestID = props.requestID || props.id || props.permissionID
      const sessionID = props.sessionID
      if (!sessionID || !requestID) break
      ctx.permissions.delete(requestID)
      out.push(v2Event("permission.replied", { sessionID, requestID }, created))
      break
    }
    case "question.asked": {
      const id = props.id || props.question?.id
      const sessionID = props.sessionID || props.question?.sessionID
      if (!id || !sessionID) break
      const form = mapQuestionToForm(props.question && props.question.questions ? props.question : { ...props, id, sessionID })
      out.push(v2Event("form.created", { form }, created))
      break
    }
    case "question.replied":
    case "question.rejected": {
      const requestID = props.requestID || props.id
      const sessionID = props.sessionID
      if (!sessionID || !requestID) break
      out.push(v2Event(type === "question.replied" ? "form.replied" : "form.cancelled", { sessionID, id: requestID }, created))
      break
    }
    case "session.retry": {
      break
    }
    default:
      break
  }
  return out
}

async function handleEventStream(req, res, target, logger) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  const writeEvent = (event) => {
    if (res.writableEnded || res.destroyed) return
    try { res.write("data: " + JSON.stringify(event) + "\n\n") } catch { /* socket closed */ }
  }
  const ctx = makeStreamContext()
  writeEvent(v2Event("server.connected", { stream: "v1-" + ctx.streamId }))
  for (const type of ["provider.updated", "model.updated", "agent.updated", "command.updated", "config.updated"]) writeEvent(v2Event(type, {}))

  const controller = new AbortController()
  res.on("close", () => controller.abort())
  const heartbeatMs = Number(target.heartbeatMs) > 0 ? Number(target.heartbeatMs) : 15000
  const heartbeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) { try { res.write(": heartbeat\n\n") } catch { /* ignore */ } } }, heartbeatMs)
  let upstream = null
  try {
    const url = target.baseUrl.replace(/\/+$/, "") + "/global/event"
    upstream = await fetch(url, {
      headers: authHeaders(target, { accept: "text/event-stream", "accept-encoding": "identity" }),
      signal: controller.signal,
      redirect: "manual",
    })
    if (!upstream.ok || !upstream.body) throw new V1Error(upstream.status || 502, "event_stream_failed", "OpenCode V1 event stream unavailable (HTTP " + upstream.status + ")")
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    const parser = new SseParser((frame) => {
      if (!frame || typeof frame.data !== "object") return
      for (const event of translateV1Event(frame.data, ctx)) writeEvent(event)
    })
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      parser.push(decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    if (!controller.signal.aborted) logger?.debug("V1 event stream ended: " + redactText(error?.message || String(error)))
  } finally {
    clearInterval(heartbeat)
    controller.abort()
    if (!res.writableEnded) { try { res.end() } catch { /* ignore */ } }
  }
}

// ---------- request routing ----------

function queryValue(url, name) {
  return url.searchParams.get(name) ?? undefined
}

function dirFromQuery(url) {
  return url.searchParams.get("location[directory]") || ""
}

function parseBody(req) {
  return readBody(req, 16 * 1024 * 1024).then((buffer) => {
    if (!buffer.length) return {}
    let value
    try { value = JSON.parse(buffer.toString("utf8")) } catch { throw new V1Error(400, "invalid_json", "Request body must be JSON") }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new V1Error(400, "invalid_json", "Request body must be a JSON object")
    return value
  })
}

async function getV1Path(target) {
  try {
    const result = await v1Fetch(target, "/path", { timeoutMs: 10000 })
    return result.json || {}
  } catch { return {} }
}

async function handleSessionList(target, url, res) {
  let sessions = null
  try {
    const result = await v1Fetch(target, "/experimental/session", { timeoutMs: 20000 })
    sessions = Array.isArray(result.json) ? result.json : []
  } catch (error) {
    if (!(error instanceof V1Error) || error.status !== 404) throw error
    const result = await v1Fetch(target, "/session", { timeoutMs: 20000 })
    sessions = Array.isArray(result.json) ? result.json : []
  }
  const parentParam = queryValue(url, "parentID")
  const archived = queryValue(url, "archived") === "true"
  const search = (queryValue(url, "search") || "").trim().toLowerCase()
  let list = sessions
  if (parentParam === "null" || parentParam === "" || parentParam === undefined) list = list.filter((session) => !session.parentID)
  else if (parentParam && parentParam !== "true") list = list.filter((session) => session.parentID === parentParam)
  list = list.filter((session) => (archived ? Boolean(session.time?.archived) : !session.time?.archived))
  if (search) list = list.filter((session) => String(session.title || "").toLowerCase().includes(search))
  list = list.slice().sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))
  const limit = Math.max(1, Math.min(500, Number(queryValue(url, "limit")) || 50))
  list = list.slice(0, limit)
  const fallbackDir = (await getV1Path(target)).directory || ""
  sendJson(res, 200, { data: list.map((session) => mapSession(session, fallbackDir)), cursor: {} })
}

async function handleCatalogs(target, res) {
  const [providerRes, agentRes, commandRes, pathRes] = await Promise.all([
    v1Fetch(target, "/provider", { timeoutMs: 30000 }).catch(() => ({ json: { all: [], default: {}, connected: [] } })),
    v1Fetch(target, "/agent", { timeoutMs: 15000 }).catch(() => ({ json: [] })),
    v1Fetch(target, "/command", { timeoutMs: 15000 }).catch(() => ({ json: [] })),
    v1Fetch(target, "/path", { timeoutMs: 10000 }).catch(() => ({ json: {} })),
  ])
  return { provider: providerRes.json || {}, agents: Array.isArray(agentRes.json) ? agentRes.json : [], commands: Array.isArray(commandRes.json) ? commandRes.json : [], path: pathRes.json || {} }
}

export async function handleV1Request(req, res, target, suffix, logger) {
  try {
    const url = new URL("http://v1.local" + suffix)
    const pathname = url.pathname
  const method = req.method.toUpperCase()
    const state = baseState(target.baseUrl)

    if (pathname === "/api/event" && method === "GET") { await handleEventStream(req, res, target, logger); return }

    if (pathname === "/api/info" && method === "GET") {
      const health = await v1Fetch(target, "/global/health", { timeoutMs: 10000 })
      sendJson(res, 200, { version: health.json?.version || "unknown", healthy: health.json?.healthy !== false, api: "v1" })
      return
    }
    if (pathname === "/api/location" && method === "GET") {
      const path = (await v1Fetch(target, "/path", { timeoutMs: 10000 })).json || {}
      let project = null
      try { project = (await v1Fetch(target, "/project/current", { timeoutMs: 10000 })).json } catch { /* optional */ }
      sendJson(res, 200, { directory: path.directory || path.worktree || "", worktree: path.worktree || path.directory || "", home: path.home || "", state: path.state || "", config: path.config || "", ...(project ? { project } : {}) })
      return
    }
    if (pathname === "/api/config" && method === "GET") {
      const config = await v1Fetch(target, "/config", { timeoutMs: 10000 })
      sendJson(res, 200, { data: config.json })
      return
    }
    if (pathname === "/api/model" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      sendJson(res, 200, { data: mapModelList(catalog.provider) })
      return
    }
    if (pathname === "/api/model/default" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      const models = mapModelList(catalog.provider)
      sendJson(res, 200, { data: defaultModelFromCatalog(catalog.provider, models) })
      return
    }
    if (pathname === "/api/provider" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      const connected = new Set(Array.isArray(catalog.provider.connected) ? catalog.provider.connected : [])
      const providers = (Array.isArray(catalog.provider.all) ? catalog.provider.all : []).map((provider) => ({
        id: provider.id, name: provider.name || provider.id, enabled: true, connected: connected.has(provider.id),
        models: Object.keys(provider.models || {}), source: provider.source || null, env: provider.env || [],
      }))
      sendJson(res, 200, { data: providers })
      return
    }
    if (pathname === "/api/agent" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      const agents = catalog.agents.map((agent) => ({
        id: agent.name, name: agent.name, description: agent.description || "", mode: agent.mode || "all",
        native: Boolean(agent.native), hidden: Boolean(agent.hidden), ...(agent.color ? { color: agent.color } : {}),
      })).filter((agent) => !agent.hidden)
      sendJson(res, 200, { data: agents })
      return
    }
    if (pathname === "/api/command" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      sendJson(res, 200, { data: catalog.commands.map((command) => ({ name: command.name, description: command.description || "", agent: command.agent, source: command.source })) })
      return
    }
    if (pathname === "/api/skill" && method === "GET") { sendJson(res, 200, { data: [] }); return }
    if (pathname === "/api/integration" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      const integrations = (Array.isArray(catalog.provider.all) ? catalog.provider.all : []).map((provider) => ({
        id: provider.id, name: provider.name || provider.id, description: "OpenCode V1 provider",
        methods: [{ id: "key", type: "key", label: "API key" }],
      }))
      sendJson(res, 200, { data: integrations })
      return
    }
    let match = /^\/api\/integration\/([^/]+)\/connect\/key$/.exec(pathname)
    if (match && method === "POST") {
      const providerID = decodeURIComponent(match[1])
      const body = await parseBody(req)
      const key = typeof body.key === "string" ? body.key : ""
      if (!key) throw new V1Error(400, "invalid_key", "API key is required")
      await v1Fetch(target, "/auth/" + encodeURIComponent(providerID), { method: "PUT", body: { type: "api", key }, timeoutMs: 15000 })
      sendJson(res, 200, { data: { integrationID: providerID, id: providerID, label: "API key" } })
      return
    }
    if (/^\/api\/integration\/[^/]+\/connect\/(oauth|command|external)(\/.*)?$/.test(pathname)) {
      sendJson(res, 200, { data: { status: "unsupported", error: "OAuth/browser sign-in is only available on OpenCode V2 servers" } }, {})
      return
    }
    if (pathname === "/api/credential" && method === "GET") {
      const catalog = await handleCatalogs(target, res)
      const credentials = (Array.isArray(catalog.provider.connected) ? catalog.provider.connected : []).map((providerID) => ({
        id: providerID, integrationID: providerID, label: "connected", active: true, createdAt: 0,
      }))
      sendJson(res, 200, { data: credentials })
      return
    }
    match = /^\/api\/credential\/([^/]+)(\/activate)?$/.exec(pathname)
    if (match) {
      const providerID = decodeURIComponent(match[1])
      if (method === "DELETE") { await v1Fetch(target, "/auth/" + encodeURIComponent(providerID), { method: "DELETE", timeoutMs: 15000 }); sendJson(res, 200, { ok: true }); return }
      if (method === "POST" && match[2]) { sendJson(res, 200, { ok: true }); return }
      if (method === "GET") { sendJson(res, 200, { data: { id: providerID, integrationID: providerID, active: true } }); return }
    }
    if (pathname === "/api/permission/request" && method === "GET") {
      const result = await v1Fetch(target, "/permission", { timeoutMs: 15000 })
      const list = (Array.isArray(result.json) ? result.json : []).map(mapPermission).filter(Boolean)
      sendJson(res, 200, { data: list })
      return
    }
    if (pathname === "/api/permission/saved" && method === "GET") { sendJson(res, 200, { data: [] }); return }
    if (/^\/api\/permission\/saved\/[^/]+$/.test(pathname)) { sendJson(res, 200, { ok: true }); return }
    if (pathname === "/api/form" && method === "GET") {
      const result = await v1Fetch(target, "/question", { timeoutMs: 15000 })
      const list = (Array.isArray(result.json) ? result.json : []).map((question) => mapQuestionToForm(question)).filter((form) => form.id && form.sessionID)
      sendJson(res, 200, { data: list })
      return
    }
    if (pathname === "/api/session" && method === "GET") { await handleSessionList(target, url, res); return }
    if (pathname === "/api/session" && method === "POST") {
      const body = await parseBody(req)
      const created = await v1Fetch(target, "/session", { method: "POST", body: { ...(body.title ? { title: String(body.title) } : {}) }, timeoutMs: 20000 })
      const session = mapSession(created.json, body.location?.directory || "")
      if (session.id) state.sessions.set(session.id, { model: body.model || null, agent: body.agent || null })
      sendJson(res, 201, { data: session })
      return
    }
    if (pathname === "/api/session/active" && method === "GET") { sendJson(res, 200, { data: {} }); return }
    match = /^\/api\/session\/([^/]+)$/.exec(pathname)
    if (match) {
      const sid = decodeURIComponent(match[1])
      if (method === "GET") {
        const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid), { timeoutMs: 15000 })
        sendJson(res, 200, { data: mapSession(result.json) })
        return
      }
      if (method === "PATCH") {
        const body = await parseBody(req)
        const patch = {}
        if (typeof body.title === "string") patch.title = body.title
        if (body.archived !== undefined) patch.time = { archived: body.archived ? Date.now() : null }
        const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid), { method: "PATCH", body: patch, timeoutMs: 15000 })
        sendJson(res, 200, { data: mapSession(result.json) })
        return
      }
      if (method === "DELETE") {
        await v1Fetch(target, "/session/" + encodeURIComponent(sid), { method: "DELETE", timeoutMs: 15000 })
        state.sessions.delete(sid)
        sendJson(res, 200, { ok: true })
        return
      }
    }
    match = /^\/api\/session\/([^/]+)\/message$/.exec(pathname)
    if (match && method === "GET") {
      const sid = decodeURIComponent(match[1])
      const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/message?limit=100000", { timeoutMs: 30000 })
      const list = (Array.isArray(result.json) ? result.json : []).map((message) => mapMessage(message, sid))
      const sorted = list.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0))
      sendJson(res, 200, { data: sorted, cursor: {} })
      return
    }
    match = /^\/api\/session\/([^/]+)\/prompt$/.exec(pathname)
    if (match && method === "POST") {
      const sid = decodeURIComponent(match[1])
      const body = await parseBody(req)
      const selection = state.sessions.get(sid) || {}
      const parts = []
      if (typeof body.text === "string" && body.text.length) parts.push({ type: "text", text: body.text })
      for (const file of Array.isArray(body.files) ? body.files : []) {
        const url = typeof file.uri === "string" ? file.uri : (typeof file.url === "string" ? file.url : "")
        if (!url) continue
        const mimeMatch = /^data:([^;,]+)/.exec(url)
        parts.push({ type: "file", mime: file.mime || mimeMatch?.[1] || "application/octet-stream", url, filename: file.name || file.filename || "file" })
      }
      if (parts.length === 0) throw new V1Error(400, "empty_prompt", "Prompt is empty")
      const payload = { parts }
      const sel = selection.model
      if (sel?.providerID && (sel.id || sel.modelID)) payload.model = { providerID: sel.providerID, modelID: sel.modelID || sel.id }
      if (sel?.variant) payload.variant = sel.variant
      if (selection.agent) payload.agent = selection.agent
      await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/prompt_async", { method: "POST", body: payload, timeoutMs: 60000 })
      sendJson(res, 200, { data: null })
      return
    }
    match = /^\/api\/session\/([^/]+)\/command$/.exec(pathname)
    if (match && method === "POST") {
      const sid = decodeURIComponent(match[1])
      const body = await parseBody(req)
      const selection = state.sessions.get(sid) || {}
      const files = Array.isArray(body.files) ? body.files.map((file) => {
        const url = typeof file.uri === "string" ? file.uri : ""
        const mime = /^data:([^;,]+)/.exec(url)?.[1] || file.mime || "application/octet-stream"
        return url ? { type: "file", mime, url, filename: file.name || "file" } : null
      }).filter(Boolean) : []
      const payload = { command: body.name, arguments: body.text || "", parts: files }
      if (selection.agent) payload.agent = selection.agent
      if (selection.model?.providerID) payload.model = selection.model.providerID + "/" + (selection.model.modelID || selection.model.id)
      await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/command", { method: "POST", body: payload, timeoutMs: 60000 })
      sendJson(res, 200, { data: {} })
      return
    }
    match = /^\/api\/session\/([^/]+)\/(interrupt|compact|fork)$/.exec(pathname)
    if (match && method === "POST") {
      const sid = decodeURIComponent(match[1])
      const action = match[2]
      const body = await parseBody(req)
      if (action === "interrupt") { await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/abort", { method: "POST", timeoutMs: 15000 }); sendJson(res, 200, { ok: true }); return }
      if (action === "compact") { await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/summarize", { method: "POST", body: {}, timeoutMs: 60000 }); sendJson(res, 200, { ok: true }); return }
      const forkBody = body.before ? { messageID: body.before } : {}
      const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/fork", { method: "POST", body: forkBody, timeoutMs: 30000 })
      sendJson(res, 200, { data: mapSession(result.json) })
      return
    }
    match = /^\/api\/session\/([^/]+)\/revert(\/stage|\/commit)?$/.exec(pathname)
    if (match) {
      const sid = decodeURIComponent(match[1])
      const action = match[2] || ""
      if (method === "POST" && action === "/stage") {
        const body = await parseBody(req)
        const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/revert", { method: "POST", body: { messageID: body.messageID, ...(body.partID ? { partID: body.partID } : {}) }, timeoutMs: 20000 })
        sendJson(res, 200, { data: mapSession(result.json) })
        return
      }
      if (method === "POST" && action === "/commit") { sendJson(res, 200, { ok: true }); return }
      if (method === "DELETE" && !action) { await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/unrevert", { method: "POST", timeoutMs: 20000 }); sendJson(res, 200, { ok: true }); return }
    }
    match = /^\/api\/session\/([^/]+)\/diff$/.exec(pathname)
    if (match && method === "GET") {
      const sid = decodeURIComponent(match[1])
      const messageID = queryValue(url, "messageID")
      const result = await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/diff" + (messageID ? "?messageID=" + encodeURIComponent(messageID) : ""), { timeoutMs: 20000 })
      sendJson(res, 200, { data: Array.isArray(result.json) ? result.json : [] })
      return
    }
    match = /^\/api\/session\/([^/]+)\/model$/.exec(pathname)
    if (match && method === "POST") {
      const sid = decodeURIComponent(match[1])
      const body = await parseBody(req)
      const current = state.sessions.get(sid) || {}
      state.sessions.set(sid, { ...current, model: body.model || null })
      sendJson(res, 200, { data: { model: body.model || null } })
      return
    }
    match = /^\/api\/session\/([^/]+)\/agent$/.exec(pathname)
    if (match && method === "POST") {
      const sid = decodeURIComponent(match[1])
      const body = await parseBody(req)
      const current = state.sessions.get(sid) || {}
      state.sessions.set(sid, { ...current, agent: body.agent || null })
      sendJson(res, 200, { data: { agent: body.agent || null } })
      return
    }
    match = /^\/api\/session\/([^/]+)\/permission$/.exec(pathname)
    if (match && method === "GET") {
      const sid = decodeURIComponent(match[1])
      const result = await v1Fetch(target, "/permission", { timeoutMs: 15000 })
      const list = (Array.isArray(result.json) ? result.json : []).map(mapPermission).filter((item) => item && item.sessionID === sid)
      sendJson(res, 200, { data: list })
      return
    }
    match = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(pathname)
    if (match && method === "POST") {
      const requestID = decodeURIComponent(match[2])
      const body = await parseBody(req)
      const reply = body.decision === "always" ? "always" : body.decision === "reject" ? "reject" : "once"
      await v1Fetch(target, "/permission/" + encodeURIComponent(requestID) + "/reply", { method: "POST", body: { reply, ...(body.message ? { message: String(body.message) } : {}) }, timeoutMs: 15000 })
      sendJson(res, 200, { ok: true })
      return
    }
    match = /^\/api\/session\/([^/]+)\/form$/.exec(pathname)
    if (match && method === "GET") {
      const sid = decodeURIComponent(match[1])
      const result = await v1Fetch(target, "/question", { timeoutMs: 15000 })
      const list = (Array.isArray(result.json) ? result.json : []).filter((question) => question?.sessionID === sid).map((question) => mapQuestionToForm(question)).filter((form) => form.id)
      sendJson(res, 200, { data: list })
      return
    }
    match = /^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/.exec(pathname)
    if (match && method === "POST") {
      const formID = decodeURIComponent(match[2])
      const body = await parseBody(req)
      await v1Fetch(target, "/question/" + encodeURIComponent(formID) + "/reply", { method: "POST", body: { answers: questionAnswerToV1(body.answer) }, timeoutMs: 20000 })
      sendJson(res, 200, { ok: true })
      return
    }
    match = /^\/api\/session\/([^/]+)\/form\/([^/]+)$/.exec(pathname)
    if (match && method === "DELETE") {
      const formID = decodeURIComponent(match[2])
      try {
        await v1Fetch(target, "/question/" + encodeURIComponent(formID) + "/reject", { method: "POST", timeoutMs: 15000 })
      } catch (error) {
        if (!(error instanceof V1Error) || error.status !== 404) throw error
      }
      sendJson(res, 200, { ok: true })
      return
    }
    match = /^\/api\/session\/([^/]+)\/inbox$/.exec(pathname)
    if (match && method === "GET") { sendJson(res, 200, { data: [] }); return }
    if (/^\/api\/session\/[^/]+\/inbox\/[^/]+$/.test(pathname)) {
      if (method === "DELETE" || method === "PATCH") { sendJson(res, 200, { ok: true }); return }
    }
    match = /^\/api\/experimental\/session\/([^/]+)\/context\/usage$/.exec(pathname)
    if (match && method === "GET") { sendJson(res, 200, { data: null }); return }
    match = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(pathname)
    if (match && method === "GET") {
      const sid = decodeURIComponent(match[1])
      const session = await v1Fetch(target, "/session/" + encodeURIComponent(sid), { timeoutMs: 15000 })
      const messages = await v1Fetch(target, "/session/" + encodeURIComponent(sid) + "/message?limit=100000", { timeoutMs: 30000 })
      const list = Array.isArray(messages.json) ? messages.json : []
      sendJson(res, 200, { data: { format: "opencode-v1-session-export", session: session.json, messages: list, messagesV2: list.map((message) => mapMessage(message, sid)) } })
      return
    }

    // files
    if (pathname === "/api/fs/list" && method === "GET") {
      const dir = dirFromQuery(url)
      const pathInfo = await getV1Path(target)
      const base = pathInfo.directory || pathInfo.worktree || ""
      let rel = dir || base
      if (dir && base) {
        const relative = path.relative(base, dir)
        rel = relative && !relative.startsWith("..") ? relative.split(path.sep).join("/") : dir
      }
      const result = await v1Fetch(target, "/file?path=" + encodeURIComponent(rel || "."), { timeoutMs: 15000 })
      const entries = (Array.isArray(result.json) ? result.json : []).map((entry) => ({
        path: entry.name || String(entry.path || "").replace(/\/+$/, "").split("/").pop() || "",
        type: entry.type === "directory" ? "directory" : "file",
      })).filter((entry) => entry.path)
      sendJson(res, 200, { data: entries })
      return
    }
    match = /^\/api\/fs\/read\/(.+)$/.exec(pathname)
    if (match && method === "GET") {
      const relative = decodeURIComponent(match[1])
      const dir = dirFromQuery(url)
      const pathInfo = await getV1Path(target)
      const base = pathInfo.directory || pathInfo.worktree || ""
      const absolute = path.resolve(dir || base || ".", relative)
      const rel = base ? path.relative(base, absolute).split(path.sep).join("/") : relative
      const result = await v1Fetch(target, "/file/content?path=" + encodeURIComponent(rel), { timeoutMs: 20000 })
      const content = result.json?.content ?? result.json?.text ?? ""
      const type = result.json?.type || "text"
      if (type === "text" || (type !== "binary" && typeof content === "string")) {
        const body = Buffer.from(String(content), "utf8")
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": String(body.length), "cache-control": "no-store" })
        res.end(body)
      } else {
        const body = Buffer.from(String(content || ""), "base64")
        const upstreamMime = String(result.json?.mime || "").toLowerCase()
        const mime = /^image\/(png|jpeg|jpg|gif|webp|avif)$/.test(upstreamMime) ? upstreamMime : "application/octet-stream"
        res.writeHead(200, { "content-type": mime, "content-length": String(body.length), "cache-control": "no-store" })
        res.end(body)
      }
      return
    }
    if (pathname === "/api/fs/find" && method === "GET") { sendJson(res, 200, { data: [] }); return }
    if (pathname === "/api/experimental/fs/write" && method === "POST") {
      await readBody(req, 1024).catch(() => null)
      throw new V1Error(501, "unsupported_v1", "Editing files from Studio is not supported on OpenCode V1 servers")
    }
    // VCS (read-only subset)
    if (pathname === "/api/vcs" && method === "GET") {
      const result = await v1Fetch(target, "/vcs", { timeoutMs: 15000 })
      const info = result.json || {}
      sendJson(res, 200, { data: { branch: { current: info.branch || null, default: info.default_branch || null }, provider: info.branch ? "git" : null } })
      return
    }
    if (pathname === "/api/vcs/status" && method === "GET") {
      const result = await v1Fetch(target, "/vcs/status", { timeoutMs: 15000 })
      sendJson(res, 200, { data: Array.isArray(result.json) ? result.json : [] })
      return
    }
    if (pathname === "/api/vcs/branch" && method === "GET") {
      const result = await v1Fetch(target, "/vcs", { timeoutMs: 15000 })
      const current = result.json?.branch
      sendJson(res, 200, { data: current ? [current] : [] })
      return
    }
    if (pathname === "/api/vcs/diff" && method === "GET") {
      const mode = queryValue(url, "mode") === "branch" ? "branch" : "git"
      const result = await v1Fetch(target, "/vcs/diff?mode=" + mode + "&context=" + encodeURIComponent(queryValue(url, "context") || "3"), { timeoutMs: 20000 })
      sendJson(res, 200, { data: Array.isArray(result.json) ? result.json : [] })
      return
    }
    if (pathname === "/api/worktree" && method === "GET") { sendJson(res, 200, { data: [] }); return }
    if (pathname === "/api/mcp" && method === "GET") {
      const result = await v1Fetch(target, "/mcp", { timeoutMs: 15000 })
      const raw = result.json || {}
      const list = Object.entries(raw).map(([name, value]) => ({ name, status: value?.status || "unknown", ...(value && typeof value === "object" ? value : {}) }))
      sendJson(res, 200, { data: list })
      return
    }

    // Anything else is a V2-only surface. Fail explicitly instead of hitting V1's SPA/HTML fallback.
    if (/^\/api\/(pty|worktree|experimental\/(automation|mcp)|integration\/.+\/connect)/.test(pathname)) {
      throw new V1Error(501, "unsupported_v1", "This feature requires an OpenCode V2 server")
    }
    throw new V1Error(501, "unsupported_v1", "This OpenCode V1 endpoint is not supported by Studio")
  } catch (error) {
    if (error instanceof V1Error && error.status === 404) {
      // Keep the frontend's own 404 handling for missing sessions/forms intact.
    }
    sendV1Error(res, error)
  }
}
