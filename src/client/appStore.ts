import { create } from "zustand"
import { studioJson } from "./api"

export interface Toast {
  id: string
  kind: "info" | "success" | "error" | "warn"
  text: string
}

export interface Prefs {
  theme: "dark" | "light" | "system"
  accent: string
  language: "ru" | "en"
  density: "comfortable" | "compact"
  fontSize: number
  reduceMotion: boolean
  enterToSend: boolean
  timestamps: boolean
  notifications: boolean
  favorites: string[]
  hiddenModels: string[]
  recentWorkspaces: string[]
}

const PREFS_KEY = "ocstudio.prefs"
const CONNECTION_KEY = "ocstudio.connection"
const ACTIVE_SESSION_KEY = "ocstudio.activeSession"

function defaultPrefs(): Prefs {
  const lang = typeof navigator !== "undefined" && /^ru/i.test(navigator.language || "") ? "ru" : "en"
  return {
    theme: "system",
    accent: "blue",
    language: lang,
    density: "comfortable",
    fontSize: 14,
    reduceMotion: false,
    enterToSend: true,
    timestamps: false,
    notifications: false,
    favorites: [],
    hiddenModels: [],
    recentWorkspaces: [],
  }
}

export function loadPrefs(): Prefs {
  const base = defaultPrefs()
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw)
    return { ...base, ...parsed, fontSize: Number(parsed.fontSize) || base.fontSize }
  } catch {
    return base
  }
}

export function savePrefs(prefs: Prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* storage may be unavailable */ }
}

export function persistedConnection(): string {
  try { return localStorage.getItem(CONNECTION_KEY) || "local" } catch { return "local" }
}

export function persistConnection(id: string) {
  try { localStorage.setItem(CONNECTION_KEY, id) } catch { /* ignore */ }
}

export function persistedSession(): string | null {
  try { return localStorage.getItem(ACTIVE_SESSION_KEY) || null } catch { return null }
}

export function persistSession(id: string | null) {
  try {
    if (id) localStorage.setItem(ACTIVE_SESSION_KEY, id)
    else localStorage.removeItem(ACTIVE_SESSION_KEY)
  } catch { /* ignore */ }
}

export interface AppState {
  boot: any | null
  bootLoading: boolean
  bootError: string | null
  authenticated: boolean | null
  engine: any
  connections: any[]
  settings: any
  lan: any
  background: any
  prefs: Prefs
  activeConnectionId: string
  toasts: Toast[]
  online: boolean
  init: () => Promise<void>
  login: (code: string) => Promise<void>
  pair: (code: string, name?: string) => Promise<void>
  logout: () => Promise<void>
  loadBootstrap: () => Promise<void>
  refreshHost: () => Promise<any>
  setActiveConnection: (id: string) => void
  setPrefs: (patch: Partial<Prefs>) => void
  toast: (kind: Toast["kind"], text: string) => void
  dismissToast: (id: string) => void
  hostAction: (action: "start" | "stop" | "restart" | "install" | "update") => Promise<void>
  saveSettings: (patch: any) => Promise<void>
  refreshLan: () => Promise<void>
  markOffline: (value: boolean) => void
}

export const useApp = create<AppState>((set, get) => ({
  boot: null,
  bootLoading: true,
  bootError: null,
  authenticated: null,
  engine: null,
  connections: [],
  settings: null,
  lan: null,
  background: null,
  prefs: loadPrefs(),
  activeConnectionId: persistedConnection(),
  toasts: [],
  online: typeof navigator === "undefined" ? true : navigator.onLine,

  init: async () => {
    set({ bootLoading: true, bootError: null })
    try {
      const session = await studioJson("/studio/api/auth/session")
      if (!session?.authenticated) {
        set({ authenticated: false, bootLoading: false })
        return
      }
      set({ authenticated: true })
      await get().loadBootstrap()
    } catch (error: any) {
      set({ authenticated: false, bootLoading: false, bootError: error?.message || "Host unreachable" })
    }
  },

  login: async (code) => {
    await studioJson("/studio/api/auth/login", { method: "POST", body: { code } })
    set({ authenticated: true })
    await get().loadBootstrap()
  },

  pair: async (code, name) => {
    await studioJson("/studio/api/auth/pair", { method: "POST", body: { code, name: name || defaultDeviceName() } })
    set({ authenticated: true })
    await get().loadBootstrap()
  },

  logout: async () => {
    try { await studioJson("/studio/api/auth/logout", { method: "POST" }) } catch { /* ignore */ }
    set({ authenticated: false, boot: null, engine: null, connections: [], settings: null, lan: null })
  },

  loadBootstrap: async () => {
    const boot = await studioJson("/studio/api/bootstrap")
    const connections = boot.connections || []
    let active = get().activeConnectionId || "local"
    if (!connections.some((connection: any) => connection.id === active)) active = connections[0]?.id || "local"
    set({
      boot,
      bootLoading: false,
      bootError: null,
      authenticated: true,
      engine: boot.engine,
      connections,
      settings: boot.settings,
      lan: boot.lan,
      background: boot.background,
      activeConnectionId: active,
    })
  },

  refreshHost: async () => {
    try {
      const status = await studioJson("/studio/api/host/status")
      const previous = get().engine
      set({
        engine: status,
        background: status.background || get().background,
        connections: get().connections.map((connection) => connection.id === "local" ? { ...connection, status: status.state, version: status.version, url: status.baseUrl, lastError: status.lastError } : connection),
      })
      return status || previous
    } catch { return get().engine }
  },

  setActiveConnection: (id) => {
    persistConnection(id)
    set({ activeConnectionId: id })
  },

  setPrefs: (patch) => {
    const prefs = { ...get().prefs, ...patch }
    savePrefs(prefs)
    set({ prefs })
  },

  toast: (kind, text) => {
    const id = Math.random().toString(36).slice(2)
    set({ toasts: [...get().toasts.slice(-3), { id, kind, text }] })
    setTimeout(() => get().dismissToast(id), kind === "error" ? 8000 : 4000)
  },

  dismissToast: (id) => set({ toasts: get().toasts.filter((toast) => toast.id !== id) }),

  hostAction: async (action) => {
    const tr = (key: string) => translate(get().prefs.language, key)
    try {
      const result = await studioJson("/studio/api/host/" + action, { method: "POST", body: {} })
      if (result?.status) set({ engine: result.status })
      if (action === "install" || action === "update") {
        get().toast("info", action === "install" ? tr("Downloading OpenCode…") : tr("Updating OpenCode…"))
        // Poll until the background operation finishes.
        let failures = 0
        for (let i = 0; i < 1200; i++) {
          await new Promise((resolve) => setTimeout(resolve, 1000))
          const status: any = await get().refreshHost()
          if (status?.background?.error) { get().toast("error", status.background.error); return }
          if (status?.background && !status.background.operation) { get().toast("success", tr("OpenCode is ready")); return }
          if (status?.state === "running" && !status?.updating) { get().toast("success", tr("OpenCode is ready")); return }
          if (status?.lastError) { failures += 1; if (failures > 2) { get().toast("error", status.lastError); return } }
        }
        get().toast("error", tr("Update timed out"))
      }
    } catch (error: any) {
      get().toast("error", error?.message || tr("Action failed"))
    }
  },

  saveSettings: async (patch) => {
    const tr = (key: string) => translate(get().prefs.language, key)
    try {
      const result = await studioJson("/studio/api/settings", { method: "PATCH", body: patch })
      set({ settings: result.settings, lan: result.lan || get().lan })
      get().toast("success", tr("Saved settings"))
      return result
    } catch (error: any) {
      get().toast("error", error?.message || tr("Could not save settings"))
      throw error
    }
  },

  refreshLan: async () => {
    try { set({ lan: await studioJson("/studio/api/lan/status") }) } catch { /* ignore */ }
  },

  markOffline: (value) => set({ online: value }),
}))

function defaultDeviceName(): string {
  const platform = typeof navigator !== "undefined" ? navigator.platform || "" : ""
  if (/iPhone|iPad|Android/i.test(navigator.userAgent || "")) return "Phone browser"
  if (/Mac/i.test(platform)) return "Mac browser"
  if (/Win/i.test(platform)) return "Windows browser"
  if (/Linux/i.test(platform)) return "Linux browser"
  return "Browser"
}

export function useT() {
  const language = useApp((state) => state.prefs.language)
  return (key: string, vars?: Record<string, any>) => {
    // Imported lazily to avoid a cycle with modules that import the store.
    return translateCached(language, key, vars)
  }
}

import { translate } from "./i18n"
const translateCached = translate
