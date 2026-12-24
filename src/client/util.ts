export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ")
}

export function formatDuration(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return ""
  if (ms < 1000) return Math.max(0, Math.round(ms)) + "ms"
  const totalSeconds = ms / 1000
  if (totalSeconds < 60) return (totalSeconds < 10 ? totalSeconds.toFixed(1) : Math.round(totalSeconds).toString()) + "s"
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = Math.floor(totalSeconds % 60)
  if (minutes < 60) return minutes + "m " + String(seconds).padStart(2, "0") + "s"
  const hours = Math.floor(minutes / 60)
  return hours + "h " + String(minutes % 60).padStart(2, "0") + "m"
}

export function formatRelativeTime(timestamp?: number | null, now = Date.now(), lang = "en"): string {
  if (!timestamp) return ""
  const diff = timestamp - now
  const abs = Math.abs(diff)
  const rtf = typeof Intl !== "undefined" && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(lang, { numeric: "auto" }) : null
  const fmt = (value: number, unit: Intl.RelativeTimeFormatUnit) => rtf ? rtf.format(value, unit) : String(value) + " " + unit
  if (abs < 60_000) return fmt(Math.round(diff / 1000), "second")
  if (abs < 3_600_000) return fmt(Math.round(diff / 60_000), "minute")
  if (abs < 86_400_000) return fmt(Math.round(diff / 3_600_000), "hour")
  if (abs < 2_592_000_000) return fmt(Math.round(diff / 86_400_000), "day")
  return new Date(timestamp).toLocaleDateString(lang)
}

export function formatDateTime(timestamp?: number | null, lang = "en"): string {
  if (!timestamp) return ""
  try { return new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp)) } catch { return new Date(timestamp).toLocaleString() }
}

export function formatNumber(value?: number | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "0"
  if (Math.abs(value) >= 1_000_000) return (value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1) + "M"
  if (Math.abs(value) >= 1_000) return (value / 1_000).toFixed(value >= 100_000 ? 0 : 1) + "k"
  return String(Math.round(value))
}

export function formatTokens(tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | null): string {
  if (!tokens) return "0"
  const input = tokens.input || 0
  const output = tokens.output || 0
  const reasoning = tokens.reasoning || 0
  const cacheRead = tokens.cache?.read || 0
  return formatNumber(input + output + reasoning + cacheRead)
}

export function formatCost(cost?: number | null): string {
  if (!cost) return "$0.00"
  if (cost < 0.0001) return "<$0.0001"
  if (cost < 0.01) return "$" + cost.toFixed(4)
  if (cost < 1) return "$" + cost.toFixed(3)
  return "$" + cost.toFixed(2)
}

export function stripAnsi(text: string): string {
  return String(text ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
}

export function truncate(text: string, max = 120): string {
  const value = String(text ?? "")
  return value.length > max ? value.slice(0, max - 1) + "…" : value
}

export function basename(path: string): string {
  const clean = String(path || "").replace(/\/+$/, "")
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  return index === -1 ? clean : clean.slice(index + 1) || clean
}

export function relativePath(path: string, root?: string): string {
  if (!root) return path
  const base = root.replace(/\/+$/, "") + "/"
  return path.startsWith(base) ? path.slice(base.length) : path
}

export function get(obj: any, path: string, fallback?: any): any {
  let current = obj
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return fallback
    current = current[part]
  }
  return current === undefined ? fallback : current
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error || new Error("Could not read file"))
    reader.readAsDataURL(file)
  })
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl)
  if (!match) return new Blob([dataUrl])
  const isBase64 = Boolean(match[2])
  const data = isBase64 ? atob(match[3]) : decodeURIComponent(match[3])
  const bytes = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i)
  return new Blob([bytes], { type: match[1] || "application/octet-stream" })
}

export function bytesSize(bytes?: number | null): string {
  if (!bytes && bytes !== 0) return "0 B"
  if (bytes < 1024) return bytes + " B"
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB"
  return (bytes / 1024 / 1024).toFixed(1) + " MB"
}

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "")
}

export function uid(prefix = "id"): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return prefix + "_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function androidBridge(): any {
  return typeof window !== "undefined" ? (window as any).OpenCodeStudioAndroid : null
}

function browserDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function downloadFile(filename: string, content: string | Blob, type = "application/json"): void {
  const blob = typeof content === "string" ? new Blob([content], { type }) : content
  // The Android WebView shell exposes a native download bridge because blob: downloads do not work there.
  const bridge = androidBridge()
  if (bridge && typeof bridge.saveBase64 === "function") {
    const reader = new FileReader()
    reader.onloadend = () => {
      const result = String(reader.result || "")
      const base64 = result.includes(",") ? result.slice(result.indexOf(",") + 1) : result
      try { bridge.saveBase64(filename, blob.type || type, base64) } catch { browserDownload(filename, blob) }
    }
    reader.onerror = () => browserDownload(filename, blob)
    reader.readAsDataURL(blob)
    return
  }
  browserDownload(filename, blob)
}

/** Copy text using the Android bridge when available, then the Clipboard API, then execCommand. */
export async function copyText(text: string): Promise<boolean> {
  const value = String(text ?? "")
  const bridge = androidBridge()
  if (bridge && typeof bridge.copyText === "function") {
    try { bridge.copyText(value); return true } catch { /* fall back below */ }
  }
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true }
  } catch { /* fall back below */ }
  try {
    const area = document.createElement("textarea")
    area.value = value
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.focus()
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    return ok
  } catch {
    return false
  }
}

export async function readClipboardText(): Promise<string> {
  const bridge = androidBridge()
  if (bridge && typeof bridge.getClipboardText === "function") {
    try { return String(bridge.getClipboardText() ?? "") } catch { /* fall back below */ }
  }
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText()
  } catch { /* ignore */ }
  return ""
}

/** Open an external URL in the system browser. Android WebView window.open is unreliable without a window handler. */
export function openExternalUrl(url: string): void {
  if (!url) return
  let parsed: URL
  try { parsed = new URL(url) } catch { return }
  if (!["http:", "https:", "mailto:", "tel:"].includes(parsed.protocol)) return
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.host) return
  const target = parsed.href
  const bridge = androidBridge()
  if (bridge && typeof bridge.openExternal === "function") {
    try { bridge.openExternal(target); return } catch { /* fall back below */ }
  }
  window.open(target, "_blank", "noopener,noreferrer")
}

export function isAbortError(error: any): boolean {
  return error?.name === "AbortError" || error?.code === 20
}
