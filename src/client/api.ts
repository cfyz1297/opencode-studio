import { SseParser } from "../shared/sse.mjs"

export class StudioError extends Error {
  status: number
  code: string
  details: any
  constructor(message: string, status = 0, code = "error", details?: any) {
    super(message)
    this.name = "StudioError"
    this.status = status
    this.code = code
    this.details = details
  }
}

function errorFromBody(status: number, body: any, fallback: string): StudioError {
  const code = body?.error?.code || body?._tag || body?.code || "error"
  const message = body?.error?.message || body?.message || (typeof body === "string" ? body : "") || fallback
  return new StudioError(message, status, code, body)
}

function isStudioAuthExpired(body: any): boolean {
  return body?.error?.code === "unauthorized" && body?.error?.message === "Authentication required"
}

export async function studioRaw(path: string, options: { method?: string; body?: any; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
  const method = (options.method || "GET").toUpperCase()
  const headers: Record<string, string> = { accept: "application/json", ...(options.headers || {}) }
  if (method !== "GET" && method !== "HEAD") headers["x-ocstudio-request"] = "1"
  let body: BodyInit | undefined
  if (options.body instanceof FormData) body = options.body as any
  else if (options.body !== undefined) {
    headers["content-type"] = headers["content-type"] || "application/json"
    body = JSON.stringify(options.body)
  }
  let response: Response
  try {
    response = await fetch(path, { method, headers, body, signal: options.signal, credentials: "same-origin" })
  } catch (error: any) {
    if (error?.name === "AbortError") throw error
    throw new StudioError("Cannot reach the OpenCode Studio host", 0, "network_error")
  }
  if (response.status === 401) {
    let body: any = null
    try { body = await response.clone().json() } catch { /* ignore */ }
    if (isStudioAuthExpired(body)) window.dispatchEvent(new CustomEvent("studio:unauthorized"))
    throw errorFromBody(401, body, "Authentication required")
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    let body: any = text
    try { body = text ? JSON.parse(text) : null } catch { /* keep text */ }
    throw errorFromBody(response.status, body, "Request failed (" + response.status + ")")
  }
  return response
}

export async function studioJson<T = any>(path: string, options: { method?: string; body?: any; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
  const response = await studioRaw(path, options)
  if (response.status === 204) return null as T
  const text = await response.text()
  if (!text) return null as T
  try { return JSON.parse(text) as T } catch { return text as any }
}

function appendQuery(params: URLSearchParams, key: string, value: any) {
  if (value === undefined || value === null) return
  if (Array.isArray(value)) { value.forEach((item) => appendQuery(params, key, item)); return }
  if (typeof value === "object") {
    for (const [sub, item] of Object.entries(value)) appendQuery(params, key + "[" + sub + "]", item)
    return
  }
  params.append(key, String(value))
}

export function buildQuery(query?: Record<string, any>): string {
  if (!query) return ""
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) appendQuery(params, key, value)
  const text = params.toString()
  return text ? "?" + text : ""
}

export interface OcOptions {
  query?: Record<string, any>
  body?: any
  headers?: Record<string, string>
  signal?: AbortSignal
  raw?: boolean
}

export async function oc(connId: string, method: string, apiPath: string, options: OcOptions = {}): Promise<any> {
  const url = "/studio/api/conn/" + encodeURIComponent(connId) + "/oc" + apiPath + buildQuery(options.query)
  const upper = method.toUpperCase()
  const headers: Record<string, string> = { ...(options.headers || {}) }
  const mutating = upper !== "GET" && upper !== "HEAD"
  if (mutating) headers["x-ocstudio-request"] = "1"
  let body: BodyInit | undefined
  if (options.body !== undefined && !(options.body instanceof ArrayBuffer) && !(options.body instanceof Uint8Array) && !(options.body instanceof Blob)) {
    headers["content-type"] = headers["content-type"] || "application/json"
    body = JSON.stringify(options.body)
  } else if (options.body !== undefined) {
    body = options.body as any
    if (options.body instanceof ArrayBuffer || options.body instanceof Uint8Array || options.body instanceof Blob) {
      headers["content-type"] = headers["content-type"] || "application/octet-stream"
    }
  }
  let response: Response
  try {
    response = await fetch(url, { method: upper, headers, body, signal: options.signal, credentials: "same-origin" })
  } catch (error: any) {
    if (error?.name === "AbortError") throw error
    throw new StudioError("Cannot reach OpenCode through the host", 0, "network_error")
  }
  if (response.status === 401) {
    let payload: any = null
    try { payload = await response.clone().json() } catch { /* ignore */ }
    if (payload?._tag === "UnauthorizedError") throw errorFromBody(401, payload, "OpenCode rejected the stored credentials")
    if (isStudioAuthExpired(payload)) window.dispatchEvent(new CustomEvent("studio:unauthorized"))
    throw errorFromBody(401, payload, "Authentication required")
  }
  if (options.raw) {
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      let payload: any = text
      try { payload = text ? JSON.parse(text) : null } catch { /* text */ }
      throw errorFromBody(response.status, payload, "Request failed (" + response.status + ")")
    }
    return response
  }
  const text = await response.text().catch(() => "")
  let payload: any = null
  if (text) { try { payload = JSON.parse(text) } catch { payload = text } }
  if (!response.ok) throw errorFromBody(response.status, payload, "Request failed (" + response.status + ")")
  if (response.status === 204) return null
  return payload
}

export function ocUrl(connId: string, apiPath: string, query?: Record<string, any>): string {
  return "/studio/api/conn/" + encodeURIComponent(connId) + "/oc" + apiPath + buildQuery(query)
}

export interface EventStreamHandle {
  close(): void
  status(): string
}

export function openOpencodeEvents(
  connId: string,
  handlers: {
    onEvent: (event: any) => void
    onStatus?: (status: "connecting" | "open" | "reconnecting" | "closed") => void
    onReconnect?: () => void
  },
): EventStreamHandle {
  let closed = false
  let controller: AbortController | null = null
  let attempt = 0
  let reconnectTimer: any = null
  let watchdog: any = null
  let connectTimer: any = null
  let status: string = "connecting"
  let connectedOnce = false

  const setStatus = (next: "connecting" | "open" | "reconnecting" | "closed") => {
    status = next
    handlers.onStatus?.(next)
  }

  const scheduleReconnect = () => {
    if (closed) return
    if (controller) { try { controller.abort() } catch { /* ignore */ } }
    if (watchdog) clearTimeout(watchdog)
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
    setStatus("reconnecting")
    const delay = Math.min(15_000, 800 * 2 ** Math.min(attempt, 4)) + Math.random() * 400
    attempt += 1
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect() }, delay)
  }

  const bumpWatchdog = () => {
    if (watchdog) clearTimeout(watchdog)
    watchdog = setTimeout(() => {
      // Heartbeats arrive every 15s; silence for 40s means the stream is dead.
      scheduleReconnect()
    }, 40_000)
  }

  const connect = async () => {
    if (closed) return
    setStatus(connectedOnce ? "reconnecting" : "connecting")
    controller = new AbortController()
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
    // A dead TCP path must not leave the stream stuck on a pending fetch forever.
    connectTimer = setTimeout(() => { connectTimer = null; if (!closed) scheduleReconnect() }, 15_000)
    try {
      const response = await fetch(ocUrl(connId, "/api/event"), {
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
        credentials: "same-origin",
      })
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
      if (response.status === 401) {
        let payload: any = null
        try { payload = await response.clone().json() } catch { /* ignore */ }
        if (isStudioAuthExpired(payload)) window.dispatchEvent(new CustomEvent("studio:unauthorized"))
        throw new Error("unauthorized")
      }
      if (!response.ok || !response.body) throw new Error("SSE failed with " + response.status)
      if (closed) return
      setStatus("open")
      attempt = 0
      bumpWatchdog()
      if (connectedOnce) handlers.onReconnect?.()
      connectedOnce = true
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const parser = new SseParser((frame) => {
        if (frame && typeof frame.data === "object" && frame.data?.type) handlers.onEvent(frame.data)
        else if (frame?.raw) {
          try {
            const parsed = JSON.parse(frame.raw)
            if (parsed?.type) handlers.onEvent(parsed)
          } catch { /* ignore non-JSON frames */ }
        }
      })
      while (!closed) {
        const { value, done } = await reader.read()
        if (done) break
        bumpWatchdog()
        parser.push(decoder.decode(value, { stream: true }))
      }
      parser.push(decoder.decode())
      parser.flush()
      if (!closed) scheduleReconnect()
    } catch (error: any) {
      if (closed || error?.name === "AbortError") return
      scheduleReconnect()
    }
  }

  connect()

  return {
    close() {
      closed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (watchdog) clearTimeout(watchdog)
      if (connectTimer) clearTimeout(connectTimer)
      if (controller) { try { controller.abort() } catch { /* ignore */ } }
      setStatus("closed")
    },
    status() { return status },
  }
}
