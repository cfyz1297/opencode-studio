import React, { useEffect, useRef, useState } from "react"
import { Archive, Bot, ChevronLeft, FileDiff, FolderOpen, GitFork, Loader2, RefreshCw, RotateCcw, Trash2, Users, X, Download, Activity, CheckCircle2, Circle, Clock } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { cn, downloadFile, formatCost, formatDateTime, formatNumber, formatRelativeTime, formatTokens } from "../util"
import { Badge, Button, ConfirmDialog, IconButton, Spinner, Tabs } from "./ui"
import { FileDiffCard } from "./DiffView"

function ContextBar({ session, usage }: { session: any; usage?: any }) {
  const t = useT()
  const chat = useChat()
  const model = chat.models.find((item: any) => item.providerID === session?.model?.providerID && (item.modelID || item.id) === session?.model?.id)
  const limit = usage?.window?.context || usage?.window?.size || usage?.context || model?.limit?.context || 0
  const used = usage?.estimatedTotal ?? ((session?.tokens?.input || 0) + (session?.tokens?.output || 0) + (session?.tokens?.reasoning || 0) + (session?.tokens?.cache?.read || 0))
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0
  return (
    <div className="context-bar-wrap">
      <div className="context-bar"><div className={cn("context-bar-fill", ratio > 0.85 && "is-high", ratio > 0.6 && ratio <= 0.85 && "is-mid")} style={{ width: Math.round(ratio * 100) + "%" }} /></div>
      <div className="context-bar-label">{formatNumber(used)} / {limit ? formatNumber(limit) : "?"} {t("Tokens")} ({Math.round(ratio * 100)}%)</div>
    </div>
  )
}

export default function SessionPanel({ sessionId, onClose, onNavigate, initialTab }: { sessionId: string; onClose: () => void; onNavigate: (path: string) => void; initialTab?: string }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [tab, setTab] = useState(initialTab || "overview")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [refreshingDiff, setRefreshingDiff] = useState(false)
  const touchRef = useRef<{ x: number; y: number } | null>(null)
  const session = chat.sessionCache[sessionId] || chat.sessions.find((item) => item.id === sessionId)
  const transcript = chat.transcripts[sessionId]
  const children = chat.children[sessionId] || []
  const diffs = chat.diffs[sessionId]
  const usage = chat.contextUsage[sessionId]

  useEffect(() => {
    chat.loadContextUsage(sessionId).catch(() => {})
  }, [sessionId])
  useEffect(() => {
    if (tab === "changes" && diffs === undefined) chat.loadDiff(sessionId).catch(() => {})
  }, [sessionId, tab, diffs])
  useEffect(() => {
    if (tab === "subagents") chat.loadChildren(sessionId).catch(() => {})
  }, [sessionId, tab])

  useEffect(() => { setTab(initialTab || "overview") }, [sessionId, initialTab])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const exportSession = async () => {
    if (!chat.connectionId || exporting) return
    setExporting(true)
    try {
      const response = await oc(chat.connectionId, "GET", "/api/experimental/session/" + encodeURIComponent(sessionId) + "/export")
      const data = response?.data ?? response
      downloadFile((session?.title || sessionId).replace(/[^\w.-]+/g, "_") + ".json", JSON.stringify(data, null, 2), "application/json")
    } catch (error: any) { app.toast("error", error?.message || "Export failed") } finally { setExporting(false) }
  }
  const compactSession = async () => {
    if (compacting) return
    setCompacting(true)
    try {
      await chat.compact(sessionId)
      app.toast("info", t("Compacting…"))
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setCompacting(false) }
  }
  const refreshDiff = async () => {
    if (refreshingDiff) return
    setRefreshingDiff(true)
    try { await chat.loadDiff(sessionId) } finally { setRefreshingDiff(false) }
  }

  const commitRevert = async () => {
    try {
      await chat.commitRevert(sessionId)
      app.toast("success", t("Undo applied"))
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const clearRevert = async () => {
    try {
      await chat.clearRevert(sessionId)
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const stageLastUser = async () => {
    if (!transcript) return
    const users = transcript.messages.filter((message: any) => message.type === "user")
    const last = users[users.length - 1]
    if (!last) { app.toast("info", t("No messages yet")); return }
    try {
      await chat.stageRevert(sessionId, last.id)
      app.toast("success", t("Undo staged"))
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  return (
    <aside
      className="session-panel"
      onTouchStart={(event) => {
        if (!window.matchMedia?.("(max-width: 920px)").matches || event.touches.length !== 1) return
        const touch = event.touches[0]
        touchRef.current = { x: touch.clientX, y: touch.clientY }
      }}
      onTouchMove={(event) => {
        const start = touchRef.current
        if (!start || event.touches.length === 0) return
        const touch = event.touches[0]
        const dx = touch.clientX - start.x
        const dy = touch.clientY - start.y
        if (dx > 70 && dx > Math.abs(dy) * 1.4) { touchRef.current = null; onClose() }
        else if (Math.abs(dy) > 30 && Math.abs(dy) > Math.abs(dx) * 1.4) touchRef.current = null
      }}
      onTouchEnd={() => { touchRef.current = null }}
      onTouchCancel={() => { touchRef.current = null }}
    >
      <div className="session-panel-head">
        <h3>{t("Session info")}</h3>
        <IconButton label={t("Close")} onClick={onClose}><X size={17} /></IconButton>
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "overview", label: t("Overview"), icon: <Activity size={14} /> },
          { id: "changes", label: t("Changes"), icon: <FileDiff size={14} />, count: diffs?.length || 0 },
          { id: "subagents", label: t("Subagents"), icon: <Users size={14} />, count: children.length },
        ]}
      />
      <div className="session-panel-body">
        {tab === "overview" && session ? (
          <>
            <div className="info-card">
              <div className="info-row"><span className="info-label">{t("Title")}</span><span className="info-value">{session.title || "—"}</span></div>
              <div className="info-row"><span className="info-label">{t("Session ID")}</span><span className="info-value mono small">{session.id}</span></div>
              <div className="info-row"><span className="info-label">{t("Workspace")}</span><span className="info-value mono small" title={session.location?.directory}>{session.location?.directory || "—"}</span></div>
              <div className="info-row"><span className="info-label">{t("Created")}</span><span className="info-value">{formatDateTime(session.time?.created, app.prefs.language)}</span></div>
              <div className="info-row"><span className="info-label">{t("Updated")}</span><span className="info-value">{formatDateTime(session.time?.updated, app.prefs.language)}</span></div>
              <div className="info-row"><span className="info-label">{t("Model")}</span><span className="info-value">{session.model ? session.model.providerID + "/" + session.model.id + (session.model.variant && session.model.variant !== "default" ? " · " + session.model.variant : "") : "—"}</span></div>
              <div className="info-row"><span className="info-label">{t("Agent")}</span><span className="info-value">{session.agent || "—"}</span></div>
            </div>
            <div className="info-card">
              <div className="info-card-title">{t("Context usage")}</div>
              <ContextBar session={session} usage={usage} />
              <div className="stats-grid">
                <div><div className="stat-label">{t("Tokens")}</div><div className="stat-value">{formatTokens(session.tokens)}</div></div>
                <div><div className="stat-label">{t("Cost")}</div><div className="stat-value">{formatCost(session.cost)}</div></div>
                <div><div className="stat-label">{t("input")}</div><div className="stat-value">{formatNumber(session.tokens?.input || 0)}</div></div>
                <div><div className="stat-label">{t("output")}</div><div className="stat-value">{formatNumber(session.tokens?.output || 0)}</div></div>
                <div><div className="stat-label">{t("cache read")}</div><div className="stat-value">{formatNumber(session.tokens?.cache?.read || 0)}</div></div>
                <div><div className="stat-label">{t("reasoning")}</div><div className="stat-value">{formatNumber(session.tokens?.reasoning || 0)}</div></div>
              </div>
              {Array.isArray(usage?.buckets) && usage.buckets.length ? (
                <div className="buckets">
                  {usage.buckets.slice(0, 8).map((bucket: any, index: number) => (
                    <div key={index} className="bucket-row"><span>{bucket.name || bucket.id || bucket.kind || "bucket"}</span><span className="mono small">{formatNumber(bucket.tokens || bucket.total || bucket.estimated || 0)}</span></div>
                  ))}
                </div>
              ) : null}
            </div>
            {session.revert ? (
              <div className="info-card revert-card">
                <div className="info-card-title">{t("Revert")}</div>
                <div className="muted small">{t("Revert staged")}: <code>{session.revert.messageID}</code></div>
                <div className="modal-actions-row">
                  <Button size="sm" variant="primary" onClick={commitRevert}>{t("Revert commit")}</Button>
                  <Button size="sm" variant="ghost" onClick={clearRevert}>{t("Revert clear")}</Button>
                </div>
              </div>
            ) : (
              <div className="info-card">
                <div className="info-card-title">{t("Revert")}</div>
                <div className="muted small">{t("No pending revert")}</div>
                <Button size="sm" variant="ghost" onClick={stageLastUser}><RotateCcw size={13} />{t("Undo last message")}</Button>
              </div>
            )}
            <div className="info-actions">
              <Button size="sm" variant="ghost" onClick={exportSession} busy={exporting}><Download size={14} />{t("Export chat")}</Button>
              <Button size="sm" variant="ghost" onClick={() => { const next = !session.time?.archived; chat.archiveSession(sessionId, next).then(() => { if (next) { onClose(); onNavigate("/") } }).catch((error: any) => app.toast("error", error?.message || "Failed")) }}><Archive size={14} />{session.time?.archived ? t("Unarchive") : t("Archive")}</Button>
              <Button size="sm" variant="ghost" onClick={() => chat.forkSession(sessionId).then((created: any) => { if (created?.id) { onClose(); onNavigate("/chat/" + encodeURIComponent(created.id)) } }).catch((error: any) => app.toast("error", error?.message || "Failed"))}><GitFork size={14} />{t("Fork session")}</Button>
              <Button size="sm" variant="ghost" onClick={compactSession} busy={compacting}><RefreshCw size={14} />{t("Compact")}</Button>
              <Button size="sm" variant="ghost" className="text-bad" onClick={() => setConfirmDelete(true)}><Trash2 size={14} />{t("Delete chat")}</Button>
            </div>
          </>
        ) : null}
        {tab === "changes" ? (
          <div className="changes-panel">
            <div className="panel-toolbar">
              <Button size="sm" variant="ghost" onClick={refreshDiff} busy={refreshingDiff}><RefreshCw size={13} />{t("Refresh")}</Button>
              {diffs === undefined || refreshingDiff ? <Spinner /> : null}
            </div>
            {Array.isArray(diffs) && diffs.length === 0 ? <div className="muted small pad">{t("No changes")}</div> : null}
            {(diffs || []).map((file: any, index: number) => <FileDiffCard key={file.file || index} file={file} />)}
          </div>
        ) : null}
        {tab === "subagents" ? (
          <div className="subagents-panel">
            {children.length === 0 ? <div className="muted small pad">{t("No subagents")}</div> : null}
            {children.map((child: any) => {
              const running = Boolean(chat.runtime[child.id]?.busy || chat.activeIds[child.id])
              return (
                <button key={child.id} type="button" className="subagent-row" onClick={() => { chat.selectSession(child.id).catch(() => {}); onNavigate("/chat/" + encodeURIComponent(child.id)) }}>
                  <span className={cn("status-dot", running ? "warn" : "ok")} />
                  <span className="subagent-row-main">
                    <span className="subagent-row-title">{child.title || t("Subagent")}</span>
                    <span className="subagent-row-meta">{running ? t("Running") : t("Completed")} · {formatRelativeTime(child.time?.updated || child.time?.created, Date.now(), app.prefs.language)}</span>
                  </span>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={t("Delete chat")}
        body={t("Are you sure?")}
        confirmLabel={t("Delete")}
        danger
        onCancel={() => setConfirmDelete(false)}
        onConfirm={async () => { setConfirmDelete(false); try { await chat.deleteSession(sessionId); onNavigate("/") } catch (error: any) { app.toast("error", error?.message || "Failed") } }}
      />
    </aside>
  )
}
