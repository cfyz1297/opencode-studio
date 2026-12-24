import React, { useEffect, useRef, useState } from "react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import "@xterm/xterm/css/xterm.css"
import { useT } from "../appStore"
import { oc } from "../api"
import { Button } from "./ui"
import { cn, copyText, readClipboardText } from "../util"

const KEYS: Array<{ label: string; seq: string; title: string }> = [
  { label: "Esc", seq: "\x1b", title: "Escape" },
  { label: "Tab", seq: "\t", title: "Tab" },
  { label: "Ctrl+C", seq: "\x03", title: "Interrupt" },
  { label: "Ctrl+D", seq: "\x04", title: "EOF" },
  { label: "Ctrl+Z", seq: "\x1a", title: "Suspend" },
  { label: "↑", seq: "\x1b[A", title: "Up" },
  { label: "↓", seq: "\x1b[B", title: "Down" },
  { label: "←", seq: "\x1b[D", title: "Left" },
  { label: "→", seq: "\x1b[C", title: "Right" },
]

export default function TerminalView({ connId, ptyId, directory, active }: { connId: string; ptyId: string; directory: string; active: boolean }) {
  const t = useT()
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const cursorRef = useRef<number | null>(null)
  const [status, setStatus] = useState<"connecting" | "open" | "closed" | "reconnecting">("connecting")
  const [attempt, setAttempt] = useState(0)
  const reconnectTimer = useRef<any>(null)

  useEffect(() => {
    if (!containerRef.current) return
    let disposed = false
    const light = document.documentElement.dataset.theme === "light"
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      convertEol: false,
      scrollback: 8000,
      allowProposedApi: true,
      theme: light ? { background: "#ffffff", foreground: "#1f2328", cursor: "#1f2328", selectionBackground: "#b6d7ff" } : { background: "#0d1117", foreground: "#e6edf3", cursor: "#7ff0dd", selectionBackground: "#264f78" },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(containerRef.current)
    termRef.current = term
    fitRef.current = fit
    const applyTheme = () => {
      const light = document.documentElement.dataset.theme === "light"
      term.options.theme = light ? { background: "#ffffff", foreground: "#1f2328", cursor: "#1f2328", selectionBackground: "#b6d7ff" } : { background: "#0d1117", foreground: "#e6edf3", cursor: "#7ff0dd", selectionBackground: "#264f78" }
    }
    const themeObserver = new MutationObserver(applyTheme)
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    const doFit = () => { try { fit.fit() } catch { /* not visible */ } }
    doFit()
    const observer = new ResizeObserver(() => doFit())
    observer.observe(containerRef.current)

    const resize = (cols: number, rows: number) => {
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 1) return
      oc(connId, "PUT", "/api/pty/" + encodeURIComponent(ptyId), { body: { size: { rows, cols } }, query: directory ? { location: { directory } } : undefined }).catch(() => {})
    }
    let resizeTimer: any = null
    const disposable = term.onResize(({ cols, rows }) => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => resize(cols, rows), 150)
    })
    const dataDisposable = term.onData((data) => {
      const socket = socketRef.current
      if (socket && socket.readyState === WebSocket.OPEN) socket.send(data)
    })

    const connect = () => {
      if (disposed) return
      setStatus("connecting")
      const decoder = new TextDecoder()
      const handleBinary = (buffer: ArrayBuffer) => {
        if (disposed) return
        const bytes = new Uint8Array(buffer)
        if (bytes.length > 0 && bytes[0] === 0) {
          try { const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(1))); if (typeof meta.cursor === "number") cursorRef.current = meta.cursor } catch { /* ignore malformed meta */ }
          return
        }
        term.write(decoder.decode(bytes, { stream: true }))
      }
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
      const params = new URLSearchParams()
      if (directory) params.set("directory", directory)
      if (cursorRef.current !== null) params.set("cursor", String(cursorRef.current))
      const url = protocol + "//" + window.location.host + "/studio/ws/conn/" + encodeURIComponent(connId) + "/pty/" + encodeURIComponent(ptyId) + (params.toString() ? "?" + params.toString() : "")
      const socket = new WebSocket(url)
      socket.binaryType = "arraybuffer"
      socketRef.current = socket
      socket.onopen = () => {
        if (disposed) { socket.close(); return }
        setStatus("open")
        setTimeout(() => { try { fit.fit() } catch { /* ignore */ } }, 60)
      }
      socket.onmessage = (event) => {
        if (typeof event.data === "string") { term.write(event.data); return }
        if (event.data instanceof ArrayBuffer) handleBinary(event.data)
        else if (event.data instanceof Blob) event.data.arrayBuffer().then(handleBinary).catch(() => {})
      }
      socket.onclose = (event) => {
        if (socketRef.current === socket) socketRef.current = null
        if (disposed) return
        if (event.code === 4404) { setStatus("closed"); return }
        setStatus("reconnecting")
        if (reconnectTimer.current) clearTimeout(reconnectTimer.current)
        reconnectTimer.current = setTimeout(() => { if (!disposed) connect() }, 1200)
      }
      socket.onerror = () => { try { socket.close() } catch { /* ignore */ } }
    }
    connect()

    return () => {
      disposed = true
      themeObserver.disconnect()
      observer.disconnect()
      disposable.dispose()
      dataDisposable.dispose()
      if (resizeTimer) clearTimeout(resizeTimer)
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current)
      try { socketRef.current?.close() } catch { /* ignore */ }
      socketRef.current = null
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [connId, ptyId, directory, attempt])

  useEffect(() => {
    if (!active) return
    setTimeout(() => { try { fitRef.current?.fit() } catch { /* ignore */ } }, 30)
  }, [active])

  const send = (sequence: string) => {
    const socket = socketRef.current
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(sequence)
  }
  const reconnect = () => { cursorRef.current = null; setAttempt((value) => value + 1) }

  return (
    <div className="terminal-wrap">
      <div className="terminal-keys">
        {KEYS.map((key) => <button key={key.label} type="button" className="terminal-key" title={key.title} onClick={() => send(key.seq)}>{key.label}</button>)}
        <button type="button" className="terminal-key" onClick={() => readClipboardText().then((text) => { if (text) send(text) }).catch(() => {})}>{t("Paste")}</button>
        <button type="button" className="terminal-key" onClick={() => { const term = termRef.current; if (term?.hasSelection()) copyText(term.getSelection()).catch(() => {}) }}>{t("Copy")}</button>
        <span className={cn("terminal-status", status === "open" ? "is-open" : status === "closed" ? "is-closed" : "is-wait")}>{status === "open" ? t("Connected") : status === "closed" ? t("Disconnected") : t("Connecting…")}</span>
        {status === "closed" ? <Button size="sm" variant="ghost" onClick={reconnect}>{t("Reconnect terminal")}</Button> : null}
      </div>
      <div className={cn("terminal-container", !active && "is-hidden")} ref={containerRef} />
    </div>
  )
}
