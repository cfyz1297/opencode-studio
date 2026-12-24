import React, { useMemo, useState } from "react"
import {
  Activity, Archive, Bot, Boxes, ChevronDown, Clock, FolderOpen, GitBranch, MessageSquarePlus,
  PanelLeftClose, Plug, Search, Settings, ShieldCheck, Sparkles, Terminal, Wifi, X, Plus, Server, Loader2,
} from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { cn, formatRelativeTime } from "../util"
import { Badge, ConfirmDialog, IconButton, Modal } from "./ui"

const NAV_ITEMS = [
  { path: "/models", label: "Models & providers", short: "Models", icon: Boxes },
  { path: "/permissions", label: "Permissions", short: "Permissions", icon: ShieldCheck },
  { path: "/automations", label: "Automations", short: "Automations", icon: Clock },
  { path: "/files", label: "Files", short: "Files", icon: FolderOpen },
  { path: "/terminal", label: "Terminal", short: "Terminal", icon: Terminal },
  { path: "/git", label: "Git & worktrees", short: "Git", icon: GitBranch },
  { path: "/agents", label: "Agents", short: "Agents", icon: Bot },
  { path: "/mcp", label: "MCP servers", short: "MCP", icon: Plug },
  { path: "/diagnostics", label: "Diagnostics", short: "Diagnostics", icon: Activity },
  { path: "/settings", label: "Settings", short: "Settings", icon: Settings },
]

function groupSessions(sessions: any[], now: number) {
  const startOfToday = new Date(now); startOfToday.setHours(0, 0, 0, 0)
  const today = startOfToday.getTime()
  const groups: { label: string; items: any[] }[] = [
    { label: "Active", items: [] }, { label: "Today", items: [] }, { label: "Yesterday", items: [] }, { label: "Previous 7 days", items: [] }, { label: "Older", items: [] },
  ]
  for (const session of sessions) {
    const updated = session.time?.updated || session.time?.created || 0
    if (session.runtimeBusy) groups[0].items.push(session)
    else if (updated >= today) groups[1].items.push(session)
    else if (updated >= today - 86_400_000) groups[2].items.push(session)
    else if (updated >= today - 7 * 86_400_000) groups[3].items.push(session)
    else groups[4].items.push(session)
  }
  return groups.filter((group) => group.items.length > 0)
}

export default function Sidebar({ route, navigate, open, onClose, onCollapse }: { route: { path: string; params: Record<string, string> }; navigate: (path: string) => void; open: boolean; onClose: () => void; onCollapse?: () => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<any | null>(null)
  const language = app.prefs.language
  const activeConnection = app.connections.find((connection) => connection.id === app.activeConnectionId)
  const pendingCount = Object.values(chat.sessionPermissions).reduce((sum, list) => sum + (list?.length || 0), 0)
  const filtered = useMemo(() => {
    const query = chat.searchQuery.trim().toLowerCase()
    const list = query ? chat.sessions.filter((session) => (session.title || "").toLowerCase().includes(query)) : chat.sessions
    return list.map((session) => ({ ...session, runtimeBusy: Boolean(chat.runtime[session.id]?.busy) || Boolean(chat.activeIds[session.id]) }))
  }, [chat.sessions, chat.searchQuery, chat.runtime, chat.activeIds])
  const groups = useMemo(() => groupSessions(filtered, Date.now()), [filtered])

  const newChat = () => {
    chat.selectSession(null).catch(() => {})
    navigate("/")
    onClose()
  }
  const openSession = (sid: string) => {
    navigate("/chat/" + encodeURIComponent(sid))
    onClose()
  }
  const go = (path: string) => { navigate(path); onClose() }
  const connectionStatus = activeConnection?.kind === "local"
    ? (app.engine?.state === "running" ? t("Connected") : app.engine?.state === "starting" ? t("Connecting…") : t("Disconnected"))
    : (chat.streamStatus === "open" ? t("Connected") : chat.streamStatus === "reconnecting" ? t("Reconnecting…") : chat.streamStatus === "closed" ? t("Disconnected") : t("Connecting…"))

  return (
    <>
      <div className={cn("sidebar-backdrop", open && "is-open")} onClick={onClose} />
      <aside className={cn("sidebar", open && "is-open")}>
        <div className="sidebar-top">
          <button type="button" className="brand" onClick={() => go("/")}>
            <img src="/icons/icon.svg" alt="" width={30} height={30} />
            <span className="brand-name">OpenCode Studio</span>
          </button>
          <div className="sidebar-top-actions">
            {onCollapse ? <IconButton label={t("Toggle sidebar")} className="sidebar-collapse-desktop" onClick={onCollapse}><PanelLeftClose size={16} /></IconButton> : null}
            <IconButton label={t("Close")} className="sidebar-close-mobile" onClick={onClose}><X size={18} /></IconButton>
          </div>
        </div>

        <button type="button" className="connection-card" onClick={() => setConnectionOpen(true)}>
          <span className={cn("status-dot", activeConnection?.kind === "local" ? (app.engine?.state === "running" ? "ok" : app.engine?.state === "starting" ? "warn" : "bad") : (chat.streamStatus === "open" ? "ok" : "warn"))} />
          <span className="connection-card-main">
            <span className="connection-card-name">{activeConnection?.kind === "local" ? t("This computer") : activeConnection?.name || t("Select connection")}</span>
            <span className="connection-card-meta">{connectionStatus}{activeConnection?.kind === "local" && app.engine?.version ? " · v" + app.engine.version : ""}{activeConnection?.url ? " · " + activeConnection.url.replace(/^https?:\/\//, "") : ""}</span>
          </span>
          <ChevronDown size={14} />
        </button>

        <button type="button" className="new-chat-btn" onClick={newChat}>
          <MessageSquarePlus size={18} />
          <span>{t("New chat")}</span>
        </button>

        <div className="sidebar-search">
          <Search size={15} />
          <input
            type="search"
            inputMode="search"
            enterKeyHint="search"
            autoCapitalize="off"
            spellCheck={false}
            value={chat.searchQuery}
            onChange={(event) => { chat.setSearch(event.target.value) }}
            onKeyDown={(event) => { if (event.key === "Escape" && chat.searchQuery) { event.preventDefault(); chat.setSearch("") } }}
            placeholder={t("Search chats")}
            aria-label={t("Search chats")}
          />
          {chat.searchQuery ? <button type="button" className="search-clear" aria-label={t("Clear search")} onClick={() => chat.setSearch("")}><X size={14} /></button> : null}
        </div>

        <div className="session-list" role="navigation" aria-label={t("Chats")}>
          {filtered.length === 0 ? (
            <div className="sidebar-empty">
              {chat.sessionsLoading ? <Loader2 size={16} className="spin" /> : <Sparkles size={18} />}
              <span>{chat.sessionsLoading ? t("Loading…") : chat.searchQuery.trim() ? t("No results") : t("No chats yet")}</span>
            </div>
          ) : null}
          {groups.map((group) => (
            <div key={group.label} className="session-group">
              <div className="session-group-title">{t(group.label)}</div>
              {group.items.map((session) => (
                <div key={session.id} className={cn("session-row", chat.activeSessionId === session.id && (route.path === "/" || route.path.startsWith("/chat")) && "is-active")}>
                  <button type="button" className="session-row-main" onClick={() => openSession(session.id)} title={session.title || t("New session")}>
                    <span className="session-row-title">{session.title || t("New session")}</span>
                    <span className="session-row-meta">
                      {session.runtimeBusy ? <Loader2 size={11} className="spin" /> : null}
                      {session.model?.providerID ? <span className="session-provider">{session.model.providerID}</span> : null}
                      <span>{formatRelativeTime(session.time?.updated || session.time?.created, Date.now(), language)}</span>
                    </span>
                  </button>
                  <button type="button" className="session-row-delete" title={t("Delete chat")} aria-label={t("Delete chat")} onClick={(event) => { event.stopPropagation(); setPendingDelete(session) }}>
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          ))}
          {chat.sessionsHasMore ? (
            <button type="button" className="load-more-btn" onClick={() => chat.loadMoreSessions()}>
              {chat.sessionsLoading ? <Loader2 size={13} className="spin" /> : null}{t("Show more")}
            </button>
          ) : null}
          <button type="button" className={cn("archived-toggle", chat.sessionsArchived && "is-active")} onClick={() => chat.setArchived(!chat.sessionsArchived)}>
            <Archive size={13} />{chat.sessionsArchived ? t("Hide archived") : t("Show archived")}
          </button>
        </div>

        <nav className="sidebar-nav">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon
            const active = route.path === item.path || route.path.startsWith(item.path + "/")
            return (
              <button key={item.path} type="button" className={cn("nav-item", active && "is-active")} onClick={() => go(item.path)}>
                <Icon size={16} />
                <span className="nav-label-long">{t(item.label)}</span>
                <span className="nav-label-short">{t(item.short || item.label)}</span>
                {item.path === "/permissions" && pendingCount > 0 ? <Badge tone="warn">{pendingCount}</Badge> : null}
              </button>
            )
          })}
        </nav>
      </aside>

      <Modal open={connectionOpen} onClose={() => setConnectionOpen(false)} title={t("Switch connection")}>
        <div className="connection-list">
          {app.connections.map((connection) => (
            <button
              key={connection.id}
              type="button"
              className={cn("connection-option", connection.id === app.activeConnectionId && "is-active")}
              onClick={() => {
                const switching = connection.id !== app.activeConnectionId
                app.setActiveConnection(connection.id)
                setConnectionOpen(false)
                if (switching) {
                  chat.selectSession(null).catch(() => {})
                  if (route.path.startsWith("/chat/")) navigate("/")
                }
              }}
            >
              {connection.kind === "local" ? <Server size={16} /> : <Wifi size={16} />}
              <span className="connection-option-main">
                <span className="connection-option-name">{connection.kind === "local" ? t("This computer") : connection.name}</span>
                <span className="connection-option-meta">{connection.kind === "local" ? (t("Local engine") + (app.engine?.version ? " · v" + app.engine.version : "")) : connection.url}</span>
              </span>
              {connection.id === app.activeConnectionId ? <Badge tone="good">{t("Active")}</Badge> : null}
            </button>
          ))}
        </div>
        <div className="modal-actions-row">
          <button type="button" className="btn btn-default" onClick={() => { setConnectionOpen(false); go("/connections") }}><Plus size={14} />{t("Connections")}</button>
          <button type="button" className="btn btn-default" onClick={() => { setConnectionOpen(false); go("/models") }}><Boxes size={14} />{t("Models & providers")}</button>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={t("Delete chat")}
        body={t("Are you sure?") + " " + (pendingDelete?.title || "")}
        confirmLabel={t("Delete")}
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          const target = pendingDelete
          setPendingDelete(null)
          if (target) {
            const wasActive = chat.activeSessionId === target.id
            try { await chat.deleteSession(target.id); if (wasActive) navigate("/") } catch (error: any) { app.toast("error", error?.message || "Delete failed") }
          }
        }}
      />
    </>
  )
}
