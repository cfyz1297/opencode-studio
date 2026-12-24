import React, { Suspense, useEffect, useRef, useState } from "react"
import { Plus, RotateCw, TerminalSquare, X } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Button, ConfirmDialog, EmptyState, IconButton, Spinner } from "../components/ui"
import WorkspacePicker from "../components/WorkspacePicker"
import { cn } from "../util"

const TerminalView = React.lazy(() => import("../components/TerminalView"))

export default function TerminalPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const directory = chat.workspace || chat.location?.directory || ""
  const [terminals, setTerminals] = useState<any[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [pendingClose, setPendingClose] = useState<any | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const loadSeq = useRef(0)
  activeIdRef.current = activeId

  const load = async () => {
    if (!connId || !directory) return
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const response = await oc(connId, "GET", "/api/pty", { query: { location: { directory } } })
      if (seq !== loadSeq.current) return
      const list = Array.isArray(response?.data) ? response.data : []
      setTerminals(list)
      if (!activeIdRef.current || !list.some((item: any) => item.id === activeIdRef.current)) {
        setActiveId(list.find((item: any) => item.status === "running")?.id || list[0]?.id || null)
      }
    } catch (error: any) {
      if (seq === loadSeq.current) app.toast("error", error?.message || "Failed")
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }

  useEffect(() => { setActiveId(null); load() }, [connId, directory])

  const create = async () => {
    if (!connId || !directory || creating) return
    setCreating(true)
    try {
      const response = await oc(connId, "POST", "/api/pty", { body: { cwd: directory, title: "Terminal " + (terminals.length + 1) }, query: { location: { directory } } })
      const pty = response?.data
      if (pty?.id) { setTerminals((previous) => [...previous, pty]); setActiveId(pty.id) }
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setCreating(false) }
  }

  const closeTerminal = async (pty: any) => {
    if (!connId) return
    try {
      await oc(connId, "DELETE", "/api/pty/" + encodeURIComponent(pty.id), { query: { location: { directory } } })
      const remaining = terminals.filter((item) => item.id !== pty.id)
      setTerminals(remaining)
      if (activeId === pty.id) setActiveId(remaining.find((item) => item.status === "running")?.id || remaining[0]?.id || null)
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  const activeTerminal = terminals.find((item) => item.id === activeId) || null

  return (
    <div className="page terminal-page">
      <div className="page-header">
        <div><h1>{t("Terminal")}</h1><p className="muted">{t("Terminal runs in")} {directory || "—"}</p></div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => setWorkspaceOpen(true)}>{t("Choose workspace")}</Button>
          <Button variant="ghost" onClick={load}><RotateCw size={14} />{t("Refresh")}</Button>
          <Button variant="primary" busy={creating} disabled={!directory} onClick={create}><Plus size={15} />{t("New terminal")}</Button>
        </div>
      </div>
      {!directory ? <EmptyState title={t("No workspace")} body={t("Working directory is required")} /> : null}
      {directory ? (
        <>
          <div className="terminal-tabs">
            {terminals.map((pty) => (
              <div key={pty.id} className={cn("terminal-tab", pty.id === activeId && "is-active", pty.status !== "running" && "is-exited")} onClick={() => setActiveId(pty.id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setActiveId(pty.id) } }} role="tab" aria-selected={pty.id === activeId} tabIndex={0}>
                <TerminalSquare size={14} />
                <span className="terminal-tab-title">{pty.title || pty.id}</span>
                {pty.status !== "running" ? <span className="muted small">{t("Terminal exited")}</span> : null}
                <button type="button" className="terminal-tab-close" aria-label={t("Close terminal")} onClick={(event) => { event.stopPropagation(); setPendingClose(pty) }}><X size={13} /></button>
              </div>
            ))}
            {loading && terminals.length === 0 ? <Spinner /> : null}
            {!loading && terminals.length === 0 ? <span className="muted small">{t("No terminals")}</span> : null}
          </div>
          {terminals.map((pty) => (
            pty.id === activeId ? (
              <Suspense key={pty.id} fallback={<div className="loading-chat"><Spinner /><span>{t("Loading…")}</span></div>}>
                <TerminalView connId={connId!} ptyId={pty.id} directory={directory} active />
              </Suspense>
            ) : null
          ))}
          {!activeTerminal && !loading ? (
            <div className="terminal-empty"><Button variant="primary" busy={creating} onClick={create}><Plus size={15} />{t("New terminal")}</Button></div>
          ) : null}
        </>
      ) : null}
      <WorkspacePicker open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} />
      <ConfirmDialog
        open={Boolean(pendingClose)}
        title={t("Close terminal")}
        body={pendingClose ? (pendingClose.title || pendingClose.id) : ""}
        confirmLabel={t("Close")}
        danger
        onCancel={() => setPendingClose(null)}
        onConfirm={async () => { const pty = pendingClose; setPendingClose(null); if (pty) await closeTerminal(pty) }}
      />
    </div>
  )
}
