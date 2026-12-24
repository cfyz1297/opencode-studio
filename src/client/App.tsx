import React, { useCallback, useEffect, useMemo, useState } from "react"
import { AlertTriangle, Loader2, PanelLeftOpen, RefreshCw, ServerCrash, WifiOff, X } from "lucide-react"
import { useApp, useT } from "./appStore"
import { useChat } from "./chatStore"
import { Button, IconButton } from "./components/ui"
import LoginScreen from "./components/LoginScreen"
import Sidebar from "./components/Sidebar"
import ChatView from "./components/ChatView"
import EngineGate from "./components/EngineGate"
import ConnectionsPage from "./pages/ConnectionsPage"
import ModelsPage from "./pages/ModelsPage"
import PermissionsPage from "./pages/PermissionsPage"
import AgentsPage from "./pages/AgentsPage"
import McpPage from "./pages/McpPage"
import AutomationsPage from "./pages/AutomationsPage"
import FilesPage from "./pages/FilesPage"
import TerminalPage from "./pages/TerminalPage"
import GitPage from "./pages/GitPage"
import DiagnosticsPage from "./pages/DiagnosticsPage"
import SettingsPage from "./pages/SettingsPage"
import CommandPalette from "./components/CommandPalette"
import DemoPage from "./pages/DemoPage"
import { MobileBottomNav, MobileTopBar } from "./components/MobileChrome"
import { cn } from "./util"

interface Route { path: string; params: Record<string, string> }

function parseRoute(): Route {
  let raw = window.location.hash.replace(/^#/, "")
  if (!raw) return { path: "/", params: {} }
  if (!raw.startsWith("/")) raw = "/" + raw
  const [pathPart, queryPart = ""] = raw.split("?")
  const params: Record<string, string> = {}
  for (const [key, value] of new URLSearchParams(queryPart)) params[key] = value
  let path = pathPart
  try { path = decodeURIComponent(pathPart) } catch { /* keep raw */ }
  if (path.length > 1) path = path.replace(/\/+$/, "")
  return { path, params }
}

function applyPrefs(prefs: any) {
  const root = document.documentElement
  const prefersDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)").matches : true
  const theme = prefs.theme === "system" ? (prefersDark ? "dark" : "light") : prefs.theme
  const systemReduceMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false
  root.dataset.theme = theme
  root.dataset.accent = prefs.accent || "blue"
  root.dataset.density = prefs.density || "comfortable"
  root.dataset.motion = prefs.reduceMotion || systemReduceMotion ? "reduce" : "full"
  root.style.setProperty("--app-font-size", (prefs.fontSize || 14) + "px")
  const background = theme === "light" ? "#f4f6fc" : "#080c15"
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute("content", background)
  // Android shell: keep the system bars in sync with the selected theme.
  const bridge = (window as any).OpenCodeStudioAndroid
  try { bridge?.setTheme?.(background, theme === "light") } catch { /* browser context */ }
}

function FullScreenLoader({ label }: { label: string }) {
  return (
    <div className="splash">
      <img src="/icons/icon.svg" alt="" width={56} height={56} />
      <div className="splash-title">OpenCode Studio</div>
      <div className="splash-label"><Loader2 size={14} className="spin" />{label}</div>
    </div>
  )
}

function RemoteError({ onRetry, onConnections, onSwitch }: { onRetry: () => void; onConnections: () => void; onSwitch: () => void }) {
  const t = useT()
  const chat = useChat()
  return (
    <div className="page engine-gate">
      <div className="engine-card">
        <div className="engine-icon"><WifiOff size={26} /></div>
        <h1>{t("Connection failed")}</h1>
        <p className="muted">{chat.connectionError || t("Connection failed")}</p>
        <div className="engine-actions">
          <Button variant="primary" onClick={onRetry}><RefreshCw size={15} />{t("Retry")}</Button>
          <Button variant="default" onClick={onConnections}>{t("Connections")}</Button>
          <Button variant="ghost" onClick={onSwitch}>{t("This computer")}</Button>
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [route, setRoute] = useState<Route>(() => parseRoute())
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [bootStarted, setBootStarted] = useState(false)
  const openSidebar = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 920) setSidebarOpen(true)
    else setSidebarCollapsed(false)
  }, [])

  const navigate = useCallback((path: string, options?: { replace?: boolean }) => {
    const normalized = path.startsWith("/") ? path : "/" + path
    if (options?.replace) {
      window.history.replaceState(null, "", "#" + normalized)
      setRoute(parseRoute())
    } else {
      if (window.location.hash === "#" + normalized) setRoute(parseRoute())
      else window.location.hash = "#" + normalized
    }
  }, [])

  // Initial boot: consume #login= / #pair= fragments before asking for the session.
  useEffect(() => {
    let cancelled = false
    const boot = async () => {
      const hash = window.location.hash
      const loginMatch = /^#login=(.+)$/.exec(hash)
      const pairMatch = /^#pair=(.+)$/.exec(hash)
      if (loginMatch || pairMatch) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search + "#/")
        setRoute(parseRoute())
        try {
          if (loginMatch) await useApp.getState().login(decodeURIComponent(loginMatch[1]))
          else {
            const deviceName = /Android|iPhone|iPad/i.test(navigator.userAgent) ? "Phone browser" : "Paired browser"
            await useApp.getState().pair(decodeURIComponent(pairMatch[1]), deviceName)
          }
        } catch (error: any) {
          if (!cancelled) setNotice(error?.code === "rate_limited" ? t("Too many attempts. Try again later.") : (error?.message || t("Code is invalid or expired")))
        }
      }
      if (cancelled) return
      await useApp.getState().init()
      if (!cancelled) setBootStarted(true)
    }
    boot()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const onHash = async () => {
      const hash = window.location.hash
      const loginMatch = /^#login=(.+)$/.exec(hash)
      const pairMatch = /^#pair=(.+)$/.exec(hash)
      if (!loginMatch && !pairMatch) { setRoute(parseRoute()); return }
      // A fresh login/pair link opened in the same tab after sign-out only changes the hash; consume it here too.
      window.history.replaceState(null, "", window.location.pathname + window.location.search + "#/")
      setRoute(parseRoute())
      try {
        if (loginMatch) await useApp.getState().login(decodeURIComponent(loginMatch[1]))
        else {
          const deviceName = /Android|iPhone|iPad/i.test(navigator.userAgent) ? "Phone browser" : "Paired browser"
          await useApp.getState().pair(decodeURIComponent(pairMatch[1]), deviceName)
        }
        setNotice(null)
      } catch (error: any) {
        setNotice(error?.code === "rate_limited" ? t("Too many attempts. Try again later.") : (error?.message || t("Code is invalid or expired")))
      }
    }
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [app.prefs.language])

  useEffect(() => {
    const onUnauthorized = () => {
      useApp.setState({ authenticated: false })
      useChat.getState().disconnect()
    }
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey
      if (!mod) return
      if (event.key.toLowerCase() === "k") { event.preventDefault(); setPaletteOpen(true) }
      if (event.key.toLowerCase() === "b") {
        event.preventDefault()
        if (window.innerWidth <= 920) setSidebarOpen((value) => !value)
        else setSidebarCollapsed((value) => !value)
      }
      if (event.key === ",") { event.preventDefault(); navigate("/settings") }
    }
    window.addEventListener("studio:unauthorized", onUnauthorized)
    window.addEventListener("keydown", onKey)
    return () => { window.removeEventListener("studio:unauthorized", onUnauthorized); window.removeEventListener("keydown", onKey) }
  }, [navigate])

  useEffect(() => {
    if (app.authenticated) setNotice(null)
  }, [app.authenticated])

  // Warm the lazy terminal chunk after sign-in so offline use still has xterm available.
  useEffect(() => {
    if (!app.authenticated || typeof window === "undefined") return
    let cancelled = false
    const warm = () => { if (!cancelled) import("./components/TerminalView").catch(() => {}) }
    if ("requestIdleCallback" in window) {
      const id = (window as any).requestIdleCallback(warm, { timeout: 3000 })
      return () => { cancelled = true; (window as any).cancelIdleCallback?.(id) }
    }
    const timer = setTimeout(warm, 1200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [app.authenticated])

  // Escape (and the Android back button dispatching Escape) closes the drawer/palette when no dialog consumed it.
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setSidebarOpen(false)
      setPaletteOpen(false)
    }
    window.addEventListener("keydown", onEscape)
    return () => window.removeEventListener("keydown", onEscape)
  }, [])

  // Touch gestures: swipe right on the content to open the drawer, swipe left on the drawer to close it.
  useEffect(() => {
    if (route.path === "/demo") return
    const ignore = "input, textarea, select, [contenteditable='true'], .code-block, .diff-view, table, .tool-pre, .terminal-wrap, .composer, .tabs, .menu, .agent-menu, .composer-popup, .workspace-list, .session-panel, .session-panel-backdrop, .mobile-topbar, .mobile-bottom-nav, .provider-chips, .files-toolbar, .command-palette, .modal-backdrop"
    let start: { x: number; y: number } | null = null
    const onStart = (event: TouchEvent) => {
      if (window.innerWidth > 920 || event.touches.length !== 1) return
      if (document.querySelector(".modal-backdrop")) return
      const target = event.target
      if (!(target instanceof Element)) return
      if (sidebarOpen) {
        if (!target.closest(".sidebar, .sidebar-backdrop")) return
        if (target.closest("input, textarea, select")) return
      } else {
        if (document.querySelector(".sidebar.is-open")) return
        if (target.closest(ignore) || target.closest(".sidebar")) return
      }
      const touch = event.touches[0]
      start = { x: touch.clientX, y: touch.clientY }
    }
    const onMove = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1) return
      const touch = event.touches[0]
      const dx = touch.clientX - start.x
      const dy = touch.clientY - start.y
      if (sidebarOpen) {
        if (dx < -60 && -dx > Math.abs(dy) * 1.2) { start = null; setSidebarOpen(false) }
        else if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.4) start = null
      } else {
        if (dx > 60 && dx > Math.abs(dy) * 1.2) { start = null; setSidebarOpen(true) }
        else if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.4) start = null
      }
    }
    const onEnd = () => { start = null }
    window.addEventListener("touchstart", onStart, { passive: true })
    window.addEventListener("touchmove", onMove, { passive: true })
    window.addEventListener("touchend", onEnd, { passive: true })
    window.addEventListener("touchcancel", onEnd, { passive: true })
    return () => {
      window.removeEventListener("touchstart", onStart)
      window.removeEventListener("touchmove", onMove)
      window.removeEventListener("touchend", onEnd)
      window.removeEventListener("touchcancel", onEnd)
    }
  }, [sidebarOpen, route.path])

  // Keep the shell bound to the real visible viewport on Android when the keyboard opens.
  useEffect(() => {
    const viewport = window.visualViewport
    const sync = () => {
      const height = viewport?.height || window.innerHeight
      document.documentElement.style.setProperty("--app-height", Math.round(height) + "px")
    }
    sync()
    viewport?.addEventListener("resize", sync)
    window.addEventListener("resize", sync)
    window.addEventListener("orientationchange", sync)
    return () => {
      viewport?.removeEventListener("resize", sync)
      window.removeEventListener("resize", sync)
      window.removeEventListener("orientationchange", sync)
    }
  }, [])

  // Android WebView cannot reliably open target=_blank/window.open links itself; hand external links to the system browser.
  useEffect(() => {
    if (typeof document === "undefined") return
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const anchor = target.closest("a[href]") as HTMLAnchorElement | null
      if (!anchor) return
      const bridge = (window as any).OpenCodeStudioAndroid
      if (!bridge?.openExternal) return
      let url: URL
      try { url = new URL(anchor.href, window.location.href) } catch { return }
      if (url.origin === window.location.origin) return
      if (["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) {
        event.preventDefault()
        try { bridge.openExternal(url.href) } catch { /* keep default */ }
      }
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [])

  // Apply appearance preferences and follow the system colour scheme.
  useEffect(() => {
    applyPrefs(app.prefs)
    const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null
    const motion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null
    const onChange = () => applyPrefs(useApp.getState().prefs)
    media?.addEventListener?.("change", onChange)
    motion?.addEventListener?.("change", onChange)
    return () => { media?.removeEventListener?.("change", onChange); motion?.removeEventListener?.("change", onChange) }
  }, [app.prefs])

  const activeConnection = app.connections.find((connection: any) => connection.id === app.activeConnectionId)
  const isLocal = activeConnection?.kind === "local"
  const localReady = app.engine?.state === "running"
  const engineBusy = app.engine?.state === "starting" || app.engine?.updating || Boolean(app.engine?.progress) || Boolean(app.background?.operation)

  // Poll the host while the engine is transitioning; slower when everything is steady.
  useEffect(() => {
    if (!app.authenticated) return
    let cancelled = false
    const tick = async () => { if (!cancelled) await useApp.getState().refreshHost().catch(() => {}) }
    tick()
    const delay = engineBusy || app.engine?.state !== "running" ? 1500 : 15000
    const timer = setInterval(tick, delay)
    return () => { cancelled = true; clearInterval(timer) }
  }, [app.authenticated, engineBusy, app.engine?.state])

  // Connect the chat store to the selected server once it is reachable.
  useEffect(() => {
    if (!app.authenticated || !activeConnection) return
    if (isLocal) {
      if (localReady && chat.connectionId !== "local") chat.setConnection("local").catch(() => {})
      if (!localReady && chat.connectionId === "local") {
        // Keep the last session list visible while the engine restarts; only drop the live stream.
        useChat.setState({ streamStatus: "closed" })
      }
    } else if (chat.connectionId !== activeConnection.id) {
      chat.setConnection(activeConnection.id).catch(() => {})
    }
  }, [app.authenticated, activeConnection?.id, isLocal, localReady])

  useEffect(() => {
    document.documentElement.lang = app.prefs.language
    document.title = "OpenCode Studio"
  }, [app.prefs.language])

  const page = useMemo(() => {
    switch (route.path) {
      case "/connections": return <ConnectionsPage navigate={navigate} />
      case "/settings": return <SettingsPage navigate={navigate} />
      case "/diagnostics": return <DiagnosticsPage />
      case "/models": return <ModelsPage />
      case "/permissions": return <PermissionsPage />
      case "/agents": return <AgentsPage />
      case "/mcp": return <McpPage />
      case "/automations": return <AutomationsPage />
      case "/files": return <FilesPage />
      case "/terminal": return <TerminalPage />
      case "/git": return <GitPage />
      default: return null
    }
  }, [route.path, navigate])

  if (route.path === "/demo") {
    return <DemoPage onBack={() => { navigate("/"); if (!useApp.getState().authenticated) setNotice(null) }} />
  }

  if (!bootStarted && app.authenticated === null) return <FullScreenLoader label={t("Loading…")} />
  if (!app.authenticated) return <LoginScreen notice={notice} />

  if (app.bootLoading && !app.boot) return <FullScreenLoader label={t("Loading…")} />
  if (app.bootError) return <LoginScreen notice={app.bootError} />

  const chatRoute = route.path === "/" || route.path.startsWith("/chat/")
  const freePages = route.path === "/settings" || route.path === "/connections" || route.path === "/diagnostics"
  const needsEngine = !freePages

  let main: React.ReactNode = page
  if (chatRoute) {
    if (isLocal && !localReady) main = <EngineGate navigate={navigate} />
    else if (!isLocal && chat.connectionError && !chat.sessionsLoaded) {
      main = <RemoteError onRetry={() => { chat.setConnection(activeConnection.id).catch(() => {}) }} onConnections={() => navigate("/connections")} onSwitch={() => { app.setActiveConnection("local"); navigate("/") }} />
    } else main = <ChatView route={route} navigate={navigate} onMenu={openSidebar} onPalette={() => setPaletteOpen(true)} />
  } else if (page) {
    if (needsEngine && isLocal && !localReady) main = <EngineGate navigate={navigate} />
    else main = page
  } else {
    main = <ChatView route={{ path: "/", params: {} }} navigate={navigate} onMenu={openSidebar} onPalette={() => setPaletteOpen(true)} />
  }

  const isChatScreen = chatRoute || !page
  const openNewChat = () => { chat.selectSession(null).catch(() => {}); setSidebarOpen(false) }

  return (
    <div className={cn("app-shell", sidebarCollapsed && "sidebar-collapsed")}>
      <Sidebar route={route} navigate={navigate} open={sidebarOpen} onClose={() => setSidebarOpen(false)} onCollapse={() => setSidebarCollapsed(true)} />
      <div className="app-frame">
        {sidebarCollapsed ? (
          <div className="desktop-topbar">
            <IconButton label={t("Toggle sidebar")} onClick={() => setSidebarCollapsed(false)}><PanelLeftOpen size={18} /></IconButton>
            <span className="desktop-topbar-brand"><img src="/icons/icon.svg" alt="" width={26} height={26} /><span>OpenCode Studio</span></span>
          </div>
        ) : null}
        {!isChatScreen ? <MobileTopBar onMenu={openSidebar} onPalette={() => setPaletteOpen(true)} onNewChat={openNewChat} navigate={navigate} /> : null}
        <main className="app-main">{main}</main>
        <MobileBottomNav route={route} navigate={navigate} onMenu={openSidebar} />
      </div>
      <CommandPalette open={paletteOpen && Boolean(app.authenticated) && route.path !== "/demo"} onClose={() => setPaletteOpen(false)} navigate={navigate} />
      <div className="toast-stack" aria-live="polite">
        {app.toasts.map((toast: any) => (
          <div key={toast.id} className={cn("toast", "toast-" + toast.kind)} role="status">
            <span className="toast-text">{toast.text}</span>
            <button type="button" className="toast-close" aria-label={t("Dismiss")} onClick={() => app.dismissToast(toast.id)}><X size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  )
}
