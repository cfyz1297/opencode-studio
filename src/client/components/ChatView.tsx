import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Archive, ArrowDown, ChevronLeft, CircleAlert, Download, FileDiff, FolderOpen, GitFork, Info, ListChecks, Menu,
  MessageSquare, MoreHorizontal, Paperclip, Pencil, Plus, RefreshCw, RotateCcw, Settings2, Sparkles, Square, Trash2, Users, WifiOff, X, Loader2,
  Search, SquarePen, Terminal,
} from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { cn, downloadFile, formatCost, formatNumber, formatTokens, truncate } from "../util"
import { Badge, Button, ConfirmDialog, IconButton, Spinner } from "./ui"
import MessageView from "./MessageView"
import PermissionCard from "./PermissionCard"
import FormCard from "./FormCard"
import Composer from "./Composer"
import SessionPanel from "./SessionPanel"
import WorkspacePicker from "./WorkspacePicker"

const SUGGESTIONS = [
  { key: "Explain this codebase", label: "Explain this codebase", prompt: "Explain this codebase: its structure, main components and how they fit together." },
  { key: "Find and fix a bug", label: "Find and fix a bug", prompt: "Look through the code for bugs, explain the most important one you find and fix it." },
  { key: "Review my changes", label: "Review my changes", prompt: "Review my uncommitted changes and point out bugs, risks and missing tests." },
  { key: "Write tests", label: "Write tests for this file", prompt: "Write focused tests for the main file in this workspace and run them." },
]

function ContextRing({ session }: { session: any }) {
  const chat = useChat()
  const model = chat.models.find((item: any) => item.providerID === session?.model?.providerID && (item.modelID || item.id) === session?.model?.id)
  const limit = model?.limit?.context || 0
  const used = (session?.tokens?.input || 0) + (session?.tokens?.output || 0) + (session?.tokens?.reasoning || 0) + (session?.tokens?.cache?.read || 0)
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0
  const radius = 11
  const circumference = 2 * Math.PI * radius
  return (
    <span className="context-ring" title={formatNumber(used) + " / " + (limit ? formatNumber(limit) : "?") + " tokens · " + formatCost(session?.cost)}>
      <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        <circle cx="14" cy="14" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="3" />
        <circle cx="14" cy="14" r={radius} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - ratio)} transform="rotate(-90 14 14)" className={cn("context-ring-fill", ratio > 0.85 && "is-high")} />
      </svg>
      <span className="context-ring-label">{Math.round(ratio * 100)}%</span>
    </span>
  )
}

function Welcome({ onSuggestion, onPickWorkspace }: { onSuggestion: (prompt: string) => void; onPickWorkspace: () => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const workspace = chat.workspace || chat.location?.directory || ""
  const recent = (app.prefs.recentWorkspaces || []).filter((item: string) => item && item !== workspace).slice(0, 4)
  const [sending, setSending] = useState<string | null>(null)
  const appReady = chat.connectionId && chat.catalogsLoaded
  const start = async (prompt: string) => {
    if (sending) return
    if (!workspace) { onPickWorkspace(); return }
    setSending(prompt)
    try {
      await onSuggestion(prompt)
    } catch (error: any) {
      app.toast("error", error?.message || t("Failed"))
    } finally { setSending(null) }
  }
  const hasModels = chat.models.some((model: any) => model.enabled !== false && (!model.type || model.type === "chat"))
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <div className="welcome-logo"><img src="/icons/icon.svg" alt="" width={52} height={52} /></div>
        <h1>{t("How can I help you today?")}</h1>
        <p className="muted">{t("Ask anything about your code, run commands, edit files, or plan a change.")}</p>
        <button type="button" className="workspace-chip" onClick={onPickWorkspace} title={t("Choose workspace")}>
          <FolderOpen size={15} /><span className="workspace-chip-path">{workspace || t("No workspace selected")}</span><Pencil size={13} />
        </button>
        {appReady && chat.catalogsLoaded && !hasModels ? (
          <div className="welcome-notice"><CircleAlert size={16} /><span>{t("Connect a provider to choose a model.")}</span><a className="link-btn" href="#/models">{t("Models & providers")}</a></div>
        ) : null}
        <div className="suggestion-grid">
          {SUGGESTIONS.map((suggestion) => (
            <button key={suggestion.key} type="button" className="suggestion-card" disabled={Boolean(sending)} onClick={() => start(suggestion.prompt)}>
              {sending === suggestion.prompt ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
              <span>{t(suggestion.label)}</span>
            </button>
          ))}
        </div>
        {recent.length > 0 ? (
          <div className="welcome-recent">
            <span className="muted small">{t("Recent workspaces")}:</span>
            {recent.map((item: string) => (
              <button key={item} type="button" className="chip" onClick={() => chat.setWorkspace(item)} title={item}>{item.split(/[\\/]/).filter(Boolean).pop() || item}</button>
            ))}
          </div>
        ) : null}
      </div>
      <Composer sessionId={null} className="welcome-composer" />
    </div>
  )
}

function SessionHeader({ sessionId, session, navigate, onMenu, onPanel, panelOpen, onPalette }: any) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(session?.title || "")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const menuRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => { setEditing(false); setTitle(session?.title || "") }, [sessionId, session?.title])
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const details = menuRef.current
      if (details?.open && !details.contains(event.target as Node)) details.open = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && menuRef.current?.open) menuRef.current.open = false
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown) }
  }, [])
  const children = chat.children[sessionId] || []
  const runningChildren = children.filter((child: any) => chat.runtime[child.id]?.busy || chat.activeIds[child.id]).length
  const transcript = chat.transcripts[sessionId]
  const busy = Boolean(transcript?.busy || chat.runtime[sessionId]?.busy || chat.activeIds[sessionId])
  const saveTitle = async () => {
    setEditing(false)
    const next = title.trim()
    if (next && next !== (session?.title || "")) {
      try { await chat.renameSession(sessionId, next) } catch (error: any) { app.toast("error", error?.message || "Failed") }
    } else setTitle(session?.title || "")
  }
  const closeMenu = () => { if (menuRef.current) menuRef.current.open = false }
  const newChat = () => { closeMenu(); chat.selectSession(null).catch(() => {}); navigate("/") }
  const exportSession = async () => {
    closeMenu()
    if (!chat.connectionId) return
    try {
      const response = await oc(chat.connectionId, "GET", "/api/experimental/session/" + encodeURIComponent(sessionId) + "/export")
      downloadFile((session?.title || sessionId).replace(/[^\w.-]+/g, "_") + ".json", JSON.stringify(response?.data ?? response, null, 2), "application/json")
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const stageRevert = async () => {
    closeMenu()
    if (!chat.connectionId || !transcript) return
    const users = transcript.messages.filter((message: any) => message.type === "user")
    const last = users[users.length - 1]
    if (!last) { app.toast("info", t("No messages yet")); return }
    try {
      await chat.stageRevert(sessionId, last.id)
      app.toast("success", t("Undo staged"))
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const archived = Boolean(session?.time?.archived)
  return (
    <header className="chat-header">
      <div className="chat-header-left">
        {session?.parentID ? (
          <button type="button" className="back-parent" onClick={() => { chat.selectSession(session.parentID).catch(() => {}); navigate("/chat/" + encodeURIComponent(session.parentID)) }} title={t("Back")}>
            <ChevronLeft size={16} /><span>{t("Back")}</span>
          </button>
        ) : null}
        {editing ? (
          <input
            className="title-input"
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={saveTitle}
            onKeyDown={(event) => { if (event.key === "Enter") saveTitle(); if (event.key === "Escape") { setEditing(false); setTitle(session?.title || "") } }}
            aria-label={t("Session title")}
          />
        ) : (
          <button type="button" className="title-btn" onClick={() => { setTitle(session?.title || ""); setEditing(true) }} title={t("Rename chat")}>
            <span className={cn("title-dot", busy && "is-busy")} aria-hidden="true" />
            <span className="title-text">{session?.title || t("New session")}</span>
            <Pencil size={13} className="title-pencil" />
          </button>
        )}
        <div className="chat-header-meta">
          {busy ? <span className="pill pill-warn"><Loader2 size={11} className="spin" />{t("Running")}</span> : null}
          {archived ? <Badge>{t("Archived")}</Badge> : null}
          {session?.location?.directory ? <span className="workspace-label" title={session.location.directory}><FolderOpen size={12} /><span>{truncate(session.location.directory, 48)}</span></span> : null}
          {children.length > 0 ? (
            <button type="button" className="subagent-chip" onClick={() => onPanel("subagents")} title={t("Subagents")}>
              <Users size={12} />{runningChildren > 0 ? <Loader2 size={11} className="spin" /> : null}<span>{children.length}</span>
            </button>
          ) : null}
        </div>
      </div>
      <div className="chat-header-right">
        <ContextRing session={session} />
        <IconButton label={t("Session info")} onClick={() => onPanel()} active={panelOpen}><Info size={17} /></IconButton>
        <IconButton label={t("New chat")} className="chat-new-btn" onClick={newChat}><SquarePen size={17} /></IconButton>
        <details className="menu" ref={menuRef}>
          <summary className="icon-btn" aria-label={t("More")} title={t("More")}><MoreHorizontal size={18} /></summary>
          <div className="menu-list">
            <button type="button" onClick={() => { closeMenu(); onPalette?.() }}><Search size={14} />{t("Command palette")}</button>
            <button type="button" onClick={() => { closeMenu(); chat.compact(sessionId).catch((error: any) => app.toast("error", error?.message || "Failed")) }}><RefreshCw size={14} />{t("Compact")}</button>
            <button type="button" onClick={() => { closeMenu(); chat.forkSession(sessionId).then((created: any) => { if (created?.id) navigate("/chat/" + encodeURIComponent(created.id)) }).catch((error: any) => app.toast("error", error?.message || "Failed")) }}><GitFork size={14} />{t("Fork session")}</button>
            <button type="button" onClick={exportSession}><Download size={14} />{t("Export chat")}</button>
            <button type="button" onClick={stageRevert}><RotateCcw size={14} />{t("Undo last message")}</button>
            <button type="button" onClick={() => { closeMenu(); navigate("/files") }}><FolderOpen size={14} />{t("Files")}</button>
            <button type="button" onClick={() => { closeMenu(); navigate("/terminal") }}><Terminal size={14} />{t("Terminal")}</button>
            <button type="button" onClick={() => { closeMenu(); const next = !archived; chat.archiveSession(sessionId, next).then(() => { if (next) navigate("/") }).catch((error: any) => app.toast("error", error?.message || "Failed")) }}><Archive size={14} />{archived ? t("Unarchive") : t("Archive")}</button>
            <button type="button" className="danger" onClick={() => { closeMenu(); setConfirmDelete(true) }}><Trash2 size={14} />{t("Delete chat")}</button>
          </div>
        </details>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={t("Delete chat")}
        body={t("Are you sure?")}
        confirmLabel={t("Delete")}
        danger
        onCancel={() => setConfirmDelete(false)}
        onConfirm={async () => { setConfirmDelete(false); try { await chat.deleteSession(sessionId); navigate("/") } catch (error: any) { app.toast("error", error?.message || "Failed") } }}
      />
    </header>
  )
}

function SessionView({ sessionId, navigate, onPanel, panelOpen }: any) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const transcript = chat.transcripts[sessionId]
  const session = chat.sessionCache[sessionId] || chat.sessions.find((item) => item.id === sessionId)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const lastMessageIdRef = useRef<string | null>(null)
  const [showJump, setShowJump] = useState(false)
  const [revertBusy, setRevertBusy] = useState<"commit" | "clear" | null>(null)
  const permissions = chat.sessionPermissions[sessionId] || []
  const forms = chat.sessionForms[sessionId] || []
  const busy = Boolean(transcript?.busy || chat.runtime[sessionId]?.busy || chat.activeIds[sessionId])
  const messages = transcript?.messages || []
  const lastMessage = messages[messages.length - 1]
  const runtimeError = chat.runtime[sessionId]?.error || transcript?.lastError

  useEffect(() => { chat.loadChildren(sessionId).catch(() => {}) }, [sessionId])

  const scrollToBottom = useCallback((smooth = false) => {
    const element = scrollRef.current
    if (!element) return
    if (smooth) element.scrollTo({ top: element.scrollHeight, behavior: "smooth" })
    else element.scrollTop = element.scrollHeight
  }, [])

  useEffect(() => {
    stickRef.current = true
    lastMessageIdRef.current = null
    setShowJump(false)
    requestAnimationFrame(() => scrollToBottom(false))
  }, [sessionId, scrollToBottom])

  useEffect(() => {
    const newest = messages[messages.length - 1]
    const previous = lastMessageIdRef.current
    if (newest?.id && newest.id !== previous) {
      if (previous && newest.type === "user") stickRef.current = true
      lastMessageIdRef.current = newest.id
    }
    if (stickRef.current) requestAnimationFrame(() => scrollToBottom(false))
  }, [transcript?.rev, busy, permissions.length, forms.length, scrollToBottom])

  const onScroll = () => {
    const element = scrollRef.current
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    stickRef.current = distance < 140
    setShowJump(distance > 240)
  }

  const loadOlder = async () => {
    const element = scrollRef.current
    const beforeHeight = element?.scrollHeight || 0
    const beforeTop = element?.scrollTop || 0
    stickRef.current = false
    try {
      await chat.loadOlderMessages(sessionId)
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (element) element.scrollTop = beforeTop + (element.scrollHeight - beforeHeight)
      }))
    } catch (error: any) {
      app.toast("error", error?.message || t("Failed"))
    }
  }

  if (!transcript || (transcript.loading && !transcript.loaded)) {
    return (
      <div className="session-view">
        <div className="loading-chat"><Spinner size={22} /><span>{t("Loading messages…")}</span></div>
        <Composer sessionId={sessionId} />
      </div>
    )
  }

  return (
    <div className="session-view">
      {transcript.offline ? (
        <div className="offline-banner chat-offline-banner" role="status"><WifiOff size={14} /><span>{t("Showing cached messages. The server is unreachable.")}</span><Button size="sm" variant="ghost" onClick={() => chat.loadSession(sessionId, { silent: true }).catch(() => {})}>{t("Retry")}</Button></div>
      ) : null}
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="chat-column">
          {transcript.hasOlder ? (
            <div className="older-row">
              <Button size="sm" variant="ghost" busy={transcript.loadingOlder} onClick={loadOlder}>{t("Load older messages")}</Button>
            </div>
          ) : null}
          {transcript.error ? <div className="error-banner" role="alert">{transcript.error}<Button size="sm" variant="ghost" onClick={() => chat.loadSession(sessionId, { silent: true }).catch(() => {})}>{t("Retry")}</Button></div> : null}
          {messages.length === 0 && !busy ? (
            <div className="empty-chat">
              <Sparkles size={20} />
              <p className="muted">{t("No messages yet")}</p>
            </div>
          ) : null}
          {messages.map((message: any, index: number) => (
            <MessageView
              key={message.id}
              message={message}
              sessionId={sessionId}
              busy={busy}
              streaming={Boolean(busy && index === messages.length - 1 && message.type === "assistant")}
              onOpenSession={(childId: string) => { chat.selectSession(childId).catch(() => {}); navigate("/chat/" + encodeURIComponent(childId)) }}
              onFork={(beforeId: string) => { chat.forkSession(sessionId, beforeId).then((created: any) => { if (created?.id) navigate("/chat/" + encodeURIComponent(created.id)) }).catch((error: any) => app.toast("error", error?.message || "Failed")) }}
            />
          ))}
          {transcript.compaction ? (
            <div className="compaction-progress">
              <Loader2 size={14} className="spin" />
              <div><div>{t("Compacting…")}</div>{transcript.compaction.text ? <div className="muted small">{truncate(transcript.compaction.text, 300)}</div> : null}</div>
            </div>
          ) : null}
          {busy && (!lastMessage || (lastMessage.type !== "assistant" && lastMessage.type !== "tool")) && !transcript.compaction ? (
            <div className="thinking-row"><Loader2 size={15} className="spin" /><span>{t("Waiting for model…")}</span></div>
          ) : null}
          {runtimeError ? (
            <div className="message-error execution-error" role="alert">
              <CircleAlert size={16} />
              <div><div className="message-error-title">{t("Execution failed")}</div><div>{runtimeError.message || runtimeError.type || String(runtimeError)}</div></div>
            </div>
          ) : null}
          <div className="chat-bottom-space" />
        </div>
      </div>
      {showJump ? (
        <button type="button" className="jump-bottom" onClick={() => { scrollToBottom(true); stickRef.current = true }} aria-label={t("Jump to bottom")} title={t("Jump to bottom")}><ArrowDown size={16} /></button>
      ) : null}
      <div className="composer-dock">
        {session?.revert ? (
          <div className="revert-banner" role="status">
            <span className="revert-banner-icon"><RotateCcw size={15} /></span>
            <div className="revert-banner-text">
              <strong>{t("Undo staged")}</strong>
              <span>{t("Apply to remove the last turn from the chat, or cancel.")}</span>
            </div>
            <div className="revert-banner-actions">
              <Button size="sm" variant="primary" busy={revertBusy === "commit"} disabled={revertBusy !== null} onClick={async () => {
                setRevertBusy("commit")
                try { await chat.commitRevert(sessionId); app.toast("success", t("Undo applied")) } catch (error: any) { app.toast("error", error?.message || t("Failed")) } finally { setRevertBusy(null) }
              }}>{t("Apply")}</Button>
              <Button size="sm" variant="ghost" busy={revertBusy === "clear"} disabled={revertBusy !== null} onClick={async () => {
                setRevertBusy("clear")
                try { await chat.clearRevert(sessionId) } catch (error: any) { app.toast("error", error?.message || t("Failed")) } finally { setRevertBusy(null) }
              }}>{t("Cancel")}</Button>
            </div>
          </div>
        ) : null}
        {transcript.inbox.length > 0 ? (
          <div className="inbox-queue">
            {transcript.inbox.map((item: any) => (
              <div key={item.id} className="inbox-item">
                <span className="inbox-item-type">{item.type === "compaction" ? t("Compact") : item.type === "user" ? t("Queued") : item.type}</span>
                <span className="inbox-item-text" title={item.payload?.text || ""}>{truncate(item.payload?.text || item.payload?.description || "", 90)}</span>
                <span className="inbox-item-actions">
                  {item.type === "user" ? (
                    <button type="button" className="link-btn" onClick={() => chat.updateInbox(sessionId, item.id, item.delivery === "steer" ? "queue" : "steer").catch((error: any) => app.toast("error", error?.message || t("Failed")))}>{item.delivery === "steer" ? t("Move to queue") : t("Move to steer")}</button>
                  ) : null}
                  <button type="button" className="icon-btn icon-btn-sm" aria-label={t("Cancel message")} title={t("Cancel message")} onClick={() => chat.cancelInbox(sessionId, item.id).catch((error: any) => app.toast("error", error?.message || "Failed"))}><X size={13} /></button>
                </span>
              </div>
            ))}
          </div>
        ) : null}
        {permissions.length > 0 || forms.length > 0 ? (
          <div className="pending-stack">
            {permissions.map((request: any) => (
              <PermissionCard key={request.id} request={request} onReply={async (decision, message) => { await chat.replyPermission(sessionId, request.id, decision, message) }} />
            ))}
            {forms.map((form: any) => (
              <FormCard key={form.id} form={form} onSubmit={async (answer) => { await chat.replyForm(sessionId, form.id, answer) }} onCancel={() => chat.cancelForm(sessionId, form.id).catch(() => {})} />
            ))}
          </div>
        ) : null}
        <Composer sessionId={sessionId} />
      </div>
    </div>
  )
}

export default function ChatView({ route, navigate, onMenu, onPalette }: { route: { path: string; params: Record<string, string> }; navigate: (path: string) => void; onMenu?: () => void; onPalette?: () => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [panelOpen, setPanelOpen] = useState(() => typeof window !== "undefined" && window.innerWidth >= 1280)
  const [panelTab, setPanelTab] = useState("overview")
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [sendingSuggestion, setSendingSuggestion] = useState(false)
  const togglePanel = useCallback((tab?: string) => {
    if (tab) { setPanelTab(tab); setPanelOpen(true); return }
    setPanelTab("overview")
    setPanelOpen((open) => !(open && panelTab === "overview"))
  }, [panelTab])

  const routeSessionId = useMemo(() => {
    const match = /^\/chat\/([^/]+)$/.exec(route.path)
    if (!match) return null
    try { return decodeURIComponent(match[1]) } catch { return null }
  }, [route.path])

  useEffect(() => {
    if (routeSessionId && chat.connectionId && routeSessionId !== chat.activeSessionId) {
      chat.selectSession(routeSessionId).catch(() => {})
    }
  }, [routeSessionId, chat.connectionId])

  const activeSessionId = chat.activeSessionId
  const session = activeSessionId ? (chat.sessionCache[activeSessionId] || chat.sessions.find((item) => item.id === activeSessionId)) : null
  const activeConnection = app.connections.find((item: any) => item.id === app.activeConnectionId)
  const remoteConnection = Boolean(activeConnection && activeConnection.kind !== "local")
  const connectionReady = remoteConnection ? chat.streamStatus === "open" : app.engine?.state === "running"
  const connectionConnecting = remoteConnection ? chat.streamStatus === "connecting" || chat.streamStatus === "reconnecting" : app.engine?.state === "starting"

  const startSuggestion = async (prompt: string) => {
    const workspace = chat.workspace || chat.location?.directory
    if (!chat.connectionId) return
    const created = await chat.createSession({ directory: workspace, model: chat.modelRef || undefined, agent: chat.agentId, activate: false })
    try {
      await chat.sendPrompt(created.id, { text: prompt })
    } catch (error) {
      await chat.deleteSession(created.id).catch(() => {})
      throw error
    }
    chat.selectSession(created.id).catch(() => {})
    navigate("/chat/" + encodeURIComponent(created.id))
  }

  return (
    <div className="chat-view">
      <div className="chat-main">
        {activeSessionId ? (
          <>
            <div className="chat-header-wrap">
              <IconButton label={t("Chats")} className="chat-menu-btn" onClick={onMenu}><Menu size={19} /></IconButton>
              <SessionHeader
                sessionId={activeSessionId}
                session={session}
                navigate={navigate}
                onPanel={togglePanel}
                panelOpen={panelOpen}
                onPalette={onPalette}
              />
            </div>
            <SessionView sessionId={activeSessionId} navigate={navigate} onPanel={togglePanel} panelOpen={panelOpen} />
          </>
        ) : (
          <>
            <div className="chat-header-wrap chat-header-empty">
              <IconButton label={t("Chats")} className="chat-menu-btn" onClick={onMenu}><Menu size={19} /></IconButton>
              <div className="welcome-topbar">
                <button type="button" className="welcome-brand" onClick={() => { chat.selectSession(null).catch(() => {}); navigate("/") }} title="OpenCode Studio">
                  <img src="/icons/icon.svg" alt="" width={28} height={28} />
                  <span>OpenCode Studio</span>
                </button>
                <span className="welcome-conn">
                  <span className={cn("status-dot", connectionReady ? "ok" : connectionConnecting ? "warn" : "bad")} />
                  <span>{app.activeConnectionId === "local" ? "OpenCode " + (app.engine?.version || "") : (app.connections.find((item: any) => item.id === app.activeConnectionId)?.name || t("Connected"))}</span>
                </span>
              </div>
              <div className="chat-header-right">
                <IconButton label={t("Command palette")} onClick={onPalette}><Search size={18} /></IconButton>
              </div>
            </div>
            <Welcome onSuggestion={startSuggestion} onPickWorkspace={() => setWorkspaceOpen(true)} />
          </>
        )}
      </div>
      {activeSessionId && panelOpen ? (
        <>
          <div className="session-panel-backdrop" onClick={() => setPanelOpen(false)} />
          <SessionPanel sessionId={activeSessionId} initialTab={panelTab} onClose={() => setPanelOpen(false)} onNavigate={navigate} />
        </>
      ) : null}
      <WorkspacePicker open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} />
    </div>
  )
}
