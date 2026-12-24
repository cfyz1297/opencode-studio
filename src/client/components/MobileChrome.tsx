import React from "react"
import { FolderOpen, LayoutGrid, Menu, MessageSquare, Search, Settings, SquarePen, Terminal } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { cn } from "../util"
import { IconButton } from "./ui"

export function MobileTopBar({ onMenu, onPalette, onNewChat, navigate }: { onMenu: () => void; onPalette: () => void; onNewChat: () => void; navigate: (path: string) => void }) {
  const t = useT()
  const chat = useChat()
  const newChat = () => {
    chat.selectSession(null).catch(() => {})
    navigate("/")
    onNewChat()
  }
  return (
    <header className="mobile-topbar">
      <IconButton label={t("Chats")} onClick={onMenu}><Menu size={20} /></IconButton>
      <button type="button" className="mobile-brand" onClick={() => navigate("/")}>
        <img src="/icons/icon.svg" alt="" width={28} height={28} />
        <span>OpenCode Studio</span>
      </button>
      <div className="mobile-topbar-actions">
        <IconButton label={t("Command palette")} onClick={onPalette}><Search size={19} /></IconButton>
        <IconButton label={t("New chat")} onClick={newChat}><SquarePen size={19} /></IconButton>
      </div>
    </header>
  )
}

const TABS = [
  { path: "/", label: "Chats", icon: MessageSquare },
  { path: "/files", label: "Files", icon: FolderOpen },
  { path: "/terminal", label: "Terminal", icon: Terminal },
  { path: "/settings", label: "Settings", icon: Settings },
]

export function MobileBottomNav({ route, navigate, onMenu }: { route: { path: string; params: Record<string, string> }; navigate: (path: string) => void; onMenu: () => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const pending = Object.values(chat.sessionPermissions).reduce((sum: number, list: any) => sum + (list?.length || 0), 0)
  const isActive = (path: string) => path === "/"
    ? route.path === "/" || route.path.startsWith("/chat/")
    : route.path === path || route.path.startsWith(path + "/")
  const known = TABS.some((tab) => isActive(tab.path))
  return (
    <nav className="mobile-bottom-nav" aria-label={t("Navigation")}>
      {TABS.map((tab) => {
        const Icon = tab.icon
        const active = isActive(tab.path)
        return (
          <button key={tab.path} type="button" className={cn("mobile-tab", active && "is-active")} aria-current={active ? "page" : undefined} onClick={() => navigate(tab.path)}>
            <span className="mobile-tab-icon"><Icon size={21} strokeWidth={2} />{tab.path === "/" && pending > 0 ? <span className="mobile-tab-badge" /> : null}</span>
            <span>{t(tab.label)}</span>
          </button>
        )
      })}
      <button type="button" className={cn("mobile-tab", !known && "is-active")} onClick={onMenu}>
        <span className="mobile-tab-icon"><LayoutGrid size={21} strokeWidth={2} /></span>
        <span>{t("More")}</span>
      </button>
    </nav>
  )
}
