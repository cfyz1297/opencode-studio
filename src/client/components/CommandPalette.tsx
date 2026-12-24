import React, { useEffect, useMemo, useRef, useState } from "react"
import {
  Activity, Bot, Clock, FolderOpen, GitBranch, Languages, MessageSquarePlus, Moon, PlayCircle, Plug, Search,
  Server, Settings, Shield, Sparkles, Sun, Terminal,
} from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { Modal } from "./ui"
import { cn } from "../util"

interface PaletteAction {
  id: string
  title: string
  keywords: string
  icon: any
  hint?: string
  run: () => void
}

export default function CommandPalette({ open, onClose, navigate }: { open: boolean; onClose: () => void; navigate: (path: string) => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => { if (open) { setQuery(""); setActive(0) } }, [open])

  const actions = useMemo<PaletteAction[]>(() => {
    const go = (path: string) => () => { navigate(path); onClose() }
    const newChat = () => { chat.selectSession(null).catch(() => {}); navigate("/"); onClose() }
    const darkActive = app.prefs.theme === "dark" || (app.prefs.theme === "system" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches))
    return [
      { id: "new-chat", title: t("New chat"), icon: MessageSquarePlus, keywords: "new session chat создать чат", run: newChat },
      { id: "models", title: t("Models & providers"), icon: Sparkles, keywords: "models providers integrations keys модели провайдеры", run: go("/models") },
      { id: "permissions", title: t("Permissions"), icon: Shield, keywords: "permissions approvals rules разрешения", run: go("/permissions") },
      { id: "automations", title: t("Automations"), icon: Clock, keywords: "automations cron schedule автоматизации", run: go("/automations") },
      { id: "files", title: t("Files"), icon: FolderOpen, keywords: "files editor workspace файлы", run: go("/files") },
      { id: "terminal", title: t("Terminal"), icon: Terminal, keywords: "terminal shell pty терминал", run: go("/terminal") },
      { id: "git", title: t("Git & worktrees"), icon: GitBranch, keywords: "git worktree branch diff", run: go("/git") },
      { id: "agents", title: t("Agents"), icon: Bot, keywords: "agents commands skills агенты", run: go("/agents") },
      { id: "mcp", title: t("MCP servers"), icon: Plug, keywords: "mcp tools servers", run: go("/mcp") },
      { id: "diagnostics", title: t("Diagnostics"), icon: Activity, keywords: "diagnostics logs status диагностика", run: go("/diagnostics") },
      { id: "settings", title: t("Settings"), icon: Settings, keywords: "settings preferences настройки", run: go("/settings") },
      { id: "connections", title: t("Connections"), icon: Server, keywords: "connections remote servers lan подключения", run: go("/connections") },
      { id: "demo", title: t("Demo conversation"), icon: PlayCircle, keywords: "demo offline example демо", run: go("/demo") },
      {
        id: "theme", title: darkActive ? t("Light theme") : t("Dark theme"), icon: darkActive ? Sun : Moon,
        keywords: "theme dark light appearance тема", run: () => { app.setPrefs({ theme: darkActive ? "light" : "dark" }); onClose() },
      },
      {
        id: "language", title: app.prefs.language === "ru" ? "English" : "Русский", icon: Languages,
        keywords: "language english russian язык", run: () => { app.setPrefs({ language: app.prefs.language === "ru" ? "en" : "ru" }); onClose() },
      },
    ]
  }, [app.prefs.theme, app.prefs.language, navigate, onClose, chat, t])

  const filtered = useMemo(() => {
    const search = query.trim().toLowerCase()
    if (!search) return actions
    return actions.filter((action) => (action.title + " " + action.keywords).toLowerCase().includes(search))
  }, [actions, query])

  useEffect(() => { setActive(0) }, [query])
  useEffect(() => {
    const element = listRef.current?.querySelector<HTMLElement>(".command-palette-item.is-active")
    element?.scrollIntoView?.({ block: "nearest" })
  }, [active, filtered.length])

  const run = (action?: PaletteAction) => { if (!action) return; action.run() }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setActive((value) => filtered.length ? (value + 1) % filtered.length : 0) }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((value) => filtered.length ? (value - 1 + filtered.length) % filtered.length : 0) }
    else if (event.key === "Enter") { event.preventDefault(); run(filtered[active]) }
  }

  return (
    <Modal open={open} onClose={onClose} title={t("Command palette")} className="command-palette-modal">
      <div className="command-palette">
        <div className="command-palette-search">
          <Search size={16} />
          <input type="search" inputMode="search" enterKeyHint="search" autoCapitalize="off" spellCheck={false} autoFocus value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKeyDown} placeholder={t("Search commands")} aria-label={t("Search commands")} />
          <kbd>Esc</kbd>
        </div>
        <div className="command-palette-list" ref={listRef} role="listbox" aria-label={t("Command palette")}>
          {filtered.map((action, index) => {
            const Icon = action.icon
            return (
              <button key={action.id} type="button" role="option" aria-selected={index === active} className={cn("command-palette-item", index === active && "is-active")} onMouseEnter={() => setActive(index)} onClick={() => run(action)}>
                <Icon size={16} />
                <span>{action.title}</span>
                {action.hint ? <span className="command-palette-hint">{action.hint}</span> : null}
              </button>
            )
          })}
          {filtered.length === 0 ? <div className="command-palette-empty">{t("No commands")}</div> : null}
        </div>
      </div>
    </Modal>
  )
}
