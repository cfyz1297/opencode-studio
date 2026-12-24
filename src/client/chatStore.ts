import { create } from "zustand"
import { oc, openOpencodeEvents, type EventStreamHandle } from "./api"
import { applyTranscriptEvent, mergeMessages, sortMessages } from "../shared/transcript.mjs"
import { useApp, persistedSession, persistSession } from "./appStore"
import { translate } from "./i18n"

const SESSION_PAGE = 60

interface Transcript {
  messages: any[]
  inbox: any[]
  busy: boolean
  compaction: any
  lastError: any
  loaded: boolean
  loading: boolean
  loadingOlder: boolean
  error: string | null
  olderCursor: string | null
  hasOlder: boolean
  rev: number
  reload?: boolean
  offline?: boolean
}

interface ChatState {
  connectionId: string | null
  streamStatus: "closed" | "connecting" | "open" | "reconnecting"
  catalogsLoaded: boolean
  models: any[]
  providers: any[]
  agents: any[]
  commands: any[]
  skills: any[]
  defaultModel: any | null
  modelRef: any | null
  agentId: string
  location: any | null
  workspace: string
  sessions: any[]
  sessionsLoading: boolean
  sessionsLoaded: boolean
  sessionsHasMore: boolean
  sessionsCursor: string | null
  sessionsArchived: boolean
  searchQuery: string
  activeSessionId: string | null
  transcripts: Record<string, Transcript>
  sessionPermissions: Record<string, any[]>
  sessionForms: Record<string, any[]>
  runtime: Record<string, { busy?: boolean; error?: any; startedAt?: number }>
  activeIds: Record<string, string>
  sessionCache: Record<string, any>
  children: Record<string, any[]>
  diffs: Record<string, any[]>
  contextUsage: Record<string, any>
  drafts: Record<string, string>
  connectionError: string | null
  notificationsSeen: Record<string, boolean>
  setConnection: (connId: string) => Promise<void>
  disconnect: () => void
  resync: () => Promise<void>
  loadLocation: () => Promise<void>
  setWorkspace: (path: string) => void
  loadCatalogs: () => Promise<void>
  loadSessions: (options?: { reset?: boolean; search?: string; archived?: boolean; silent?: boolean }) => Promise<void>
  loadMoreSessions: () => Promise<void>
  setSearch: (query: string) => void
  setArchived: (archived: boolean) => void
  selectSession: (sid: string | null, options?: { force?: boolean }) => Promise<void>
  loadSession: (sid: string, options?: { silent?: boolean; replace?: boolean }) => Promise<void>
  loadOlderMessages: (sid: string) => Promise<void>
  loadSessionAux: (sid: string) => Promise<void>
  loadChildren: (sid: string) => Promise<void>
  loadActive: () => Promise<void>
  loadGlobalPending: () => Promise<void>
  createSession: (options: { directory?: string; model?: any; agent?: string; title?: string; activate?: boolean }) => Promise<any>
  sendPrompt: (sid: string, payload: { text: string; files?: any[]; delivery?: "steer" | "queue"; resume?: boolean; metadata?: any }) => Promise<any>
  interrupt: (sid: string) => Promise<void>
  compact: (sid: string) => Promise<void>
  sendCommand: (sid: string, payload: { name: string; text: string; files?: any[]; delivery?: "steer" | "queue" }) => Promise<void>
  setModelRef: (model: any | null) => Promise<void>
  setAgentId: (agentId: string) => Promise<void>
  replyPermission: (sid: string, requestID: string, decision: "once" | "always" | "reject", message?: string) => Promise<void>
  replyForm: (sid: string, formID: string, answer: Record<string, any>) => Promise<void>
  cancelForm: (sid: string, formID: string) => Promise<void>
  cancelInbox: (sid: string, inboxID: string) => Promise<void>
  updateInbox: (sid: string, inboxID: string, delivery: "steer" | "queue") => Promise<void>
  renameSession: (sid: string, title: string) => Promise<void>
  archiveSession: (sid: string, archived: boolean) => Promise<void>
  deleteSession: (sid: string) => Promise<void>
  forkSession: (sid: string, before?: string | null) => Promise<any>
  stageRevert: (sid: string, messageID: string) => Promise<void>
  commitRevert: (sid: string) => Promise<void>
  clearRevert: (sid: string) => Promise<void>
  loadDiff: (sid: string) => Promise<void>
  loadContextUsage: (sid: string) => Promise<void>
  setDraft: (key: string, text: string) => void
  patchTranscript: (sid: string, patch: Partial<Transcript>) => void
  handleEvent: (event: any) => void
}

let stream: EventStreamHandle | null = null
let streamConnection: string | null = null
let pendingEvents: any[] = []
let flushTimer: any = null
let sessionsTimer: any = null
let catalogsTimer: any = null
let sessionsRequestSeq = 0
let messagesRequestSeq: Record<string, number> = {}
let modelRequestSeq = 0
let agentRequestSeq = 0
const reloadTimers: Record<string, any> = {}
const reloadModes: Record<string, "merge" | "replace"> = {}
let engineRefreshTimer: any = null
let catalogEmptyRetries = 0
let catalogRetryTimer: any = null
let searchTimer: any = null

function sessionKey(connId: string) {
  return "ocstudio.activeSession." + connId
}

function readStoredSession(connId: string): string | null {
  try { return localStorage.getItem(sessionKey(connId)) || null } catch { return null }
}

function storeSession(connId: string, sid: string | null) {
  try {
    if (sid) localStorage.setItem(sessionKey(connId), sid)
    else localStorage.removeItem(sessionKey(connId))
  } catch { /* ignore */ }
  persistSession(sid)
}

function emptyTranscript(): Transcript {
  return { messages: [], inbox: [], busy: false, compaction: null, lastError: null, loaded: false, loading: false, loadingOlder: false, error: null, olderCursor: null, hasOlder: false, rev: 0 }
}

// ---------- offline cache (localStorage) ----------

const CACHE_SESSIONS = "ocstudio.cache.sessions."
const CACHE_MESSAGES = "ocstudio.cache.messages."

function cacheSessionsKey(connId: string) { return CACHE_SESSIONS + connId }
function cacheMessagesKey(connId: string, sid: string) { return CACHE_MESSAGES + connId + "." + sid }

function cacheableMessages(messages: any[], limit = 80) {
  const slice = messages.slice(-limit).map((message) => {
    if (message?.type === "user" && Array.isArray(message.files)) {
      return {
        ...message,
        files: message.files.map((file: any) => ({
          ...file,
          data: typeof file?.data === "string" && file.data.length > 100000 ? undefined : file?.data,
          uri: typeof file?.uri === "string" && file.uri.startsWith("data:") && file.uri.length > 100000 ? "" : file?.uri,
        })),
      }
    }
    return message
  })
  return slice
}

function saveCachedSessions(connId: string, sessions: any[]) {
  try {
    const trimmed = sessions.slice(0, 60).map((session: any) => ({
      id: session.id, projectID: session.projectID, title: session.title, parentID: session.parentID, location: session.location,
      time: session.time, model: session.model, agent: session.agent, cost: session.cost, tokens: session.tokens, revert: session.revert,
    }))
    localStorage.setItem(cacheSessionsKey(connId), JSON.stringify({ updatedAt: Date.now(), sessions: trimmed }))
  } catch { /* storage is optional */ }
}

function loadCachedSessions(connId: string): any[] {
  try {
    const raw = localStorage.getItem(cacheSessionsKey(connId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.sessions) ? parsed.sessions : []
  } catch { return [] }
}

function saveCachedTranscript(connId: string, sid: string, messages: any[], title?: string) {
  if (!connId || !sid) return
  const entry = { updatedAt: Date.now(), title: title || "", messages: cacheableMessages(messages) }
  const write = (value: any) => { localStorage.setItem(cacheMessagesKey(connId, sid), JSON.stringify(value)) }
  try {
    const text = JSON.stringify(entry)
    if (text.length > 1_500_000) {
      entry.messages = cacheableMessages(messages, 25)
      const short = JSON.stringify(entry)
      if (short.length > 2_000_000) return
      write(entry)
    } else write(entry)
  } catch {
    try {
      entry.messages = cacheableMessages(messages, 12)
      write(entry)
    } catch { /* quota exceeded or storage disabled */ }
  }
  try {
    // Keep at most 30 cached transcripts per connection.
    const prefix = CACHE_MESSAGES + connId + "."
    const keys: { key: string; updatedAt: number }[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(prefix)) continue
      let updatedAt = 0
      try { updatedAt = Number(JSON.parse(localStorage.getItem(key) || "{}").updatedAt) || 0 } catch { /* ignore */ }
      keys.push({ key, updatedAt })
    }
    keys.sort((a, b) => a.updatedAt - b.updatedAt)
    for (const extra of keys.slice(0, Math.max(0, keys.length - 30))) localStorage.removeItem(extra.key)
  } catch { /* optional */ }
}

function loadCachedTranscript(connId: string, sid: string): { messages: any[]; title?: string } | null {
  try {
    const raw = localStorage.getItem(cacheMessagesKey(connId, sid))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.messages) ? { messages: parsed.messages, title: parsed.title || undefined } : null
  } catch { return null }
}

function removeCachedTranscript(connId: string, sid: string) {
  try { localStorage.removeItem(cacheMessagesKey(connId, sid)) } catch { /* ignore */ }
}

function removeCachedSession(connId: string, sid: string) {
  try {
    const raw = localStorage.getItem(cacheSessionsKey(connId))
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed?.sessions)) return
    parsed.sessions = parsed.sessions.filter((session: any) => session.id !== sid)
    localStorage.setItem(cacheSessionsKey(connId), JSON.stringify(parsed))
  } catch { /* optional */ }
}

export function clearOfflineCache() {
  try {
    if (typeof localStorage === "undefined") return
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && (key.startsWith(CACHE_SESSIONS) || key.startsWith(CACHE_MESSAGES) || key.startsWith("ocstudio.activeSession"))) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch { /* optional */ }
}

function setSessionRevert(sid: string, revert: any) {
  const cache = { ...useChat.getState().sessionCache }
  if (!cache[sid]) return
  const next = { ...cache[sid] }
  if (revert) next.revert = revert
  else delete next.revert
  cache[sid] = next
  useChat.setState({ sessionCache: cache })
}

function clearSessionRevert(sid: string) {
  if (useChat.getState().sessionCache[sid]?.revert) setSessionRevert(sid, undefined)
}

function offlineTranscriptFallback(sid: string, current: Transcript, connId: string, error?: any): Transcript {
  const cached = loadCachedTranscript(connId, sid)
  if (cached) {
    return { ...current, messages: cached.messages, loaded: true, loading: false, loadingOlder: false, offline: true, error: null, rev: (current.rev || 0) + 1 }
  }
  return { ...current, loading: false, offline: false, error: error?.message || "Could not load messages", rev: (current.rev || 0) + 1 }
}

function isTranscriptEvent(type: string): boolean {
  return type.startsWith("session.step.") || type.startsWith("session.text.") || type.startsWith("session.reasoning.") || type.startsWith("session.tool.") || type.startsWith("session.inbox.") || type.startsWith("session.compaction.") || type.startsWith("session.revert.") || type.startsWith("session.retry.") || type === "session.synthetic" || type === "session.skill.activated" || type.startsWith("session.shell.") || type === "session.idle" || type.startsWith("session.execution.")
}

function isCatalogEvent(type: string): boolean {
  return ["provider.updated", "model.updated", "agent.updated", "command.updated", "skill.updated", "integration.updated", "credential.updated", "credential.switched", "plugin.updated", "config.updated", "mcp.status.changed", "mcp.resources.changed"].includes(type)
}

function genericNotify() {
  try {
    const app = useApp.getState()
    if (!app.prefs.notifications) return
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return
    if (typeof document !== "undefined" && !document.hidden) return
    new Notification("OpenCode Studio", { body: translate(app.prefs.language, "Approval or question waiting"), tag: "ocstudio-attention", silent: false })
  } catch { /* notifications are optional */ }
}

function scheduleSessionsRefresh() {
  if (sessionsTimer) clearTimeout(sessionsTimer)
  sessionsTimer = setTimeout(() => {
    sessionsTimer = null
    useChat.getState().loadSessions({ silent: true }).catch(() => {})
  }, 350)
}

function scheduleCatalogsRefresh() {
  if (catalogsTimer) clearTimeout(catalogsTimer)
  catalogsTimer = setTimeout(() => {
    catalogsTimer = null
    useChat.getState().loadCatalogs().catch(() => {})
  }, 500)
}

function scheduleReload(sid: string, mode: "merge" | "replace" = "merge") {
  if (mode === "replace" || !reloadModes[sid]) reloadModes[sid] = mode
  if (reloadTimers[sid]) clearTimeout(reloadTimers[sid])
  reloadTimers[sid] = setTimeout(() => {
    delete reloadTimers[sid]
    const chosen = reloadModes[sid] || "merge"
    delete reloadModes[sid]
    reloadTranscript(sid, chosen).catch(() => {})
  }, 120)
}

async function reloadTranscript(sid: string, mode: "merge" | "replace") {
  const state = useChat.getState()
  const connId = state.connectionId
  const transcript = state.transcripts[sid]
  if (!connId || !transcript) return
  const seq = (messagesRequestSeq[sid] || 0) + 1
  messagesRequestSeq[sid] = seq
  try {
    const response = await oc(connId, "GET", "/api/session/" + encodeURIComponent(sid) + "/message", { query: { limit: SESSION_PAGE } })
    const current = useChat.getState().transcripts[sid]
    if (!current || messagesRequestSeq[sid] !== seq) return
    const incoming = sortMessages(response?.data || [])
    const messages = mode === "replace" ? incoming : mergeTranscriptMessages(current.messages, incoming)
    const next: Transcript = {
      ...current,
      messages,
      loaded: true,
      loading: false,
      offline: false,
      error: null,
      olderCursor: (response?.data || []).length >= SESSION_PAGE ? (response?.cursor?.next || null) : null,
      hasOlder: (response?.data || []).length >= SESSION_PAGE && Boolean(response?.cursor?.next),
      rev: (current.rev || 0) + 1,
    }
    useChat.setState((s) => ({ transcripts: { ...s.transcripts, [sid]: next } }))
    saveCachedTranscript(connId, sid, messages, useChat.getState().sessionCache[sid]?.title)
  } catch (error: any) {
    // Keep what the event stream already showed; fall back to the offline cache when nothing is loaded.
    const current = useChat.getState().transcripts[sid]
    if (current && !current.loaded) {
      const fallback = offlineTranscriptFallback(sid, current, connId, error)
      useChat.setState((s) => ({ transcripts: { ...s.transcripts, [sid]: fallback } }))
    }
  }
}

function mergeTranscriptMessages(existing: any[], incoming: any[]): any[] {
  const byId = new Map<string, any>()
  for (const message of existing) byId.set(message.id, message)
  for (const message of incoming) {
    const current = byId.get(message.id)
    if (current && message.type === "assistant" && current.type === "assistant") {
      const currentParts = Array.isArray(current.content) ? current.content : []
      const nextParts = Array.isArray(message.content) ? message.content : []
      if (nextParts.length === 0 && currentParts.length > 0) continue
      // Keep a live streaming message's longer text if the snapshot has not caught up yet.
      if (nextParts.length === currentParts.length) {
        let keepCurrent = false
        for (let i = 0; i < nextParts.length; i++) {
          if (nextParts[i]?.type === "text" && (currentParts[i]?.text?.length || 0) > (nextParts[i]?.text?.length || 0)) keepCurrent = true
        }
        if (keepCurrent && message.time?.completed === undefined) continue
      }
    }
    byId.set(message.id, message)
  }
  return sortMessages([...byId.values()])
}

function upsertSession(list: any[], session: any): any[] {
  const index = list.findIndex((item) => item.id === session.id)
  if (index === -1) return [session, ...list]
  const copy = list.slice()
  copy[index] = { ...copy[index], ...session }
  return copy
}

export const useChat = create<ChatState>((set, get) => ({
  connectionId: null,
  streamStatus: "closed",
  catalogsLoaded: false,
  models: [],
  providers: [],
  agents: [],
  commands: [],
  skills: [],
  defaultModel: null,
  modelRef: null,
  agentId: "build",
  location: null,
  workspace: "",
  sessions: [],
  sessionsLoading: false,
  sessionsLoaded: false,
  sessionsHasMore: false,
  sessionsCursor: null,
  sessionsArchived: false,
  searchQuery: "",
  activeSessionId: null,
  transcripts: {},
  sessionPermissions: {},
  sessionForms: {},
  runtime: {},
  activeIds: {},
  sessionCache: {},
  children: {},
  diffs: {},
  contextUsage: {},
  drafts: {},
  connectionError: null,
  notificationsSeen: {},

  disconnect: () => {
    if (stream) { stream.close(); stream = null }
    streamConnection = null
    pendingEvents = []
    for (const timer of Object.values(reloadTimers)) clearTimeout(timer)
    if (flushTimer) clearTimeout(flushTimer)
    if (sessionsTimer) clearTimeout(sessionsTimer)
    if (catalogsTimer) clearTimeout(catalogsTimer)
    if (engineRefreshTimer) clearTimeout(engineRefreshTimer)
    if (catalogRetryTimer) { clearTimeout(catalogRetryTimer); catalogRetryTimer = null }
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null }
    catalogEmptyRetries = 0
    set({
      connectionId: null, streamStatus: "closed", sessions: [], sessionsLoaded: false, activeSessionId: null,
      transcripts: {}, sessionPermissions: {}, sessionForms: {}, runtime: {}, activeIds: {}, sessionCache: {},
      children: {}, diffs: {}, contextUsage: {}, connectionError: null, modelRef: null, catalogsLoaded: false,
    })
  },

  setConnection: async (connId) => {
    if (get().connectionId === connId && get().sessionsLoaded) return
    get().disconnect()
    set({
      connectionId: connId,
      searchQuery: "",
      sessionsArchived: false,
      workspace: useApp.getState().prefs.recentWorkspaces[0] || "",
      agentId: "build",
    })
    const tasks = [get().loadLocation(), get().loadCatalogs(), get().loadSessions({ reset: true }), get().loadActive(), get().loadGlobalPending()]
    await Promise.allSettled(tasks)
    const state = get()
    if (state.connectionId !== connId) return
    const stored = readStoredSession(connId)
    if (stored && state.sessions.some((session) => session.id === stored)) {
      get().selectSession(stored).catch(() => {})
    }
    if (stream) stream.close()
    streamConnection = connId
    stream = openOpencodeEvents(connId, {
      onEvent: (event) => get().handleEvent(event),
      onStatus: (status) => { if (get().connectionId === connId) set({ streamStatus: status }) },
      onReconnect: () => { if (get().connectionId === connId) get().resync().catch(() => {}) },
    })
  },

  resync: async () => {
    const connId = get().connectionId
    if (!connId) return
    await Promise.allSettled([get().loadCatalogs(), get().loadSessions({ silent: true }), get().loadActive(), get().loadGlobalPending()])
    const sid = get().activeSessionId
    if (sid && get().transcripts[sid]) {
      await Promise.allSettled([reloadTranscript(sid, "merge"), get().loadSessionAux(sid)])
    }
  },

  loadLocation: async () => {
    const connId = get().connectionId
    if (!connId) return
    try {
      const location = await oc(connId, "GET", "/api/location")
      if (get().connectionId !== connId) return
      set({ location })
      if (!get().workspace && location?.directory) set({ workspace: location.directory })
    } catch { /* location is optional */ }
  },

  setWorkspace: (path) => {
    if (!path) return
    set({ workspace: path })
    const app = useApp.getState()
    const recent = [path, ...app.prefs.recentWorkspaces.filter((item) => item !== path)].slice(0, 12)
    app.setPrefs({ recentWorkspaces: recent })
  },

  loadCatalogs: async () => {
    const connId = get().connectionId
    if (!connId) return
    const safe = async (path: string) => {
      try { return await oc(connId, "GET", path) } catch { return null }
    }
    const [modelsRes, providersRes, agentsRes, commandsRes, skillsRes, defaultRes] = await Promise.all([
      safe("/api/model"), safe("/api/provider"), safe("/api/agent"), safe("/api/command"), safe("/api/skill"), safe("/api/model/default"),
    ])
    if (get().connectionId !== connId) return
    const models = Array.isArray(modelsRes?.data) ? modelsRes.data : []
    // The catalog can finish loading shortly after the engine starts; retry a few times instead of waiting for an event.
    if (models.length === 0) {
      catalogEmptyRetries += 1
      if (catalogEmptyRetries <= 12) {
        if (catalogRetryTimer) clearTimeout(catalogRetryTimer)
        catalogRetryTimer = setTimeout(() => { catalogRetryTimer = null; if (get().connectionId === connId) get().loadCatalogs().catch(() => {}) }, 2500)
      }
    } else {
      catalogEmptyRetries = 0
    }
    const providers = Array.isArray(providersRes?.data) ? providersRes.data : []
    const agents = Array.isArray(agentsRes?.data) ? agentsRes.data : []
    const commands = Array.isArray(commandsRes?.data) ? commandsRes.data : []
    const skills = Array.isArray(skillsRes?.data) ? skillsRes.data : []
    const defaultModel = defaultRes?.data && typeof defaultRes.data === "object" ? defaultRes.data : null
    const state = get()
    let modelRef = state.modelRef
    const validModel = (ref: any) => ref && models.some((model: any) => model.providerID === ref.providerID && (model.modelID || model.id) === ref.id)
    if (!validModel(modelRef)) {
      const candidate = defaultModel || models.find((model: any) => model.enabled !== false && (!model.type || model.type === "chat"))
      if (candidate) modelRef = { providerID: candidate.providerID, id: candidate.modelID || candidate.id }
      else modelRef = null
    }
    let agentId = state.agentId
    if (!agents.some((agent: any) => agent.id === agentId && agent.mode !== "subagent")) {
      const primary = agents.find((agent: any) => agent.id === "build" && agent.mode !== "subagent") || agents.find((agent: any) => (agent.mode === "primary" || agent.mode === "all") && agent.id !== "plan") || agents.find((agent: any) => agent.mode !== "subagent")
      agentId = primary?.id || "build"
    }
    set({ models, providers, agents, commands, skills, defaultModel, catalogsLoaded: true, modelRef, agentId })
  },

  loadSessions: async (options = {}) => {
    const connId = get().connectionId
    if (!connId) return
    const state = get()
    const search = options.search !== undefined ? options.search : state.searchQuery
    const archived = options.archived !== undefined ? options.archived : state.sessionsArchived
    const reset = options.reset !== false
    const seq = ++sessionsRequestSeq
    if (reset && !options.silent) set({ sessionsLoading: true })
    try {
      const query: any = { limit: 50, order: "desc", parentID: "null" }
      if (search) query.search = search
      query.archived = archived ? "true" : "false"
      if (!reset && state.sessionsCursor) query.cursor = state.sessionsCursor
      const response = await oc(connId, "GET", "/api/session", { query })
      if (get().connectionId !== connId || seq !== sessionsRequestSeq) return
      const incoming = (response?.data || []).filter((session: any) => !session.parentID)
      const merged = reset ? incoming : [...get().sessions, ...incoming.filter((session: any) => !get().sessions.some((existing: any) => existing.id === session.id))]
      const cache = { ...get().sessionCache }
      for (const session of merged) cache[session.id] = { ...(cache[session.id] || {}), ...session }
      set({
        sessions: merged,
        sessionsLoading: false,
        sessionsLoaded: true,
        sessionsCursor: response?.cursor?.next || null,
        sessionsHasMore: (response?.data || []).length >= 50 && Boolean(response?.cursor?.next),
        sessionCache: cache,
        connectionError: null,
      })
      if (reset) saveCachedSessions(connId, merged)
      if (reset) {
        const stored = readStoredSession(connId)
        const active = get().activeSessionId
        if (!active && stored && merged.some((session: any) => session.id === stored)) get().selectSession(stored).catch(() => {})
        else if (active && !merged.some((session: any) => session.id === active)) {
          // Keep an active session that is merely filtered out (archived/search), but do not drop it silently.
        }
      }
    } catch (error: any) {
      if (get().connectionId !== connId || seq !== sessionsRequestSeq) return
      if (options.silent) return
      const cachedSessions = reset ? loadCachedSessions(connId) : []
      if (cachedSessions.length > 0) {
        const cache: Record<string, any> = { ...get().sessionCache }
        for (const session of cachedSessions) cache[session.id] = { ...(cache[session.id] || {}), ...session }
        set({ sessions: cachedSessions, sessionsLoading: false, sessionsLoaded: true, sessionCache: cache, connectionError: null })
        const stored = readStoredSession(connId)
        if (!get().activeSessionId && stored && cachedSessions.some((session: any) => session.id === stored)) get().selectSession(stored).catch(() => {})
      } else {
        set({ sessionsLoading: false, sessionsLoaded: true, connectionError: error?.message || "Could not load sessions" })
      }
    }
  },

  loadMoreSessions: async () => {
    if (get().sessionsLoading || !get().sessionsHasMore) return
    await get().loadSessions({ reset: false })
  },

  setSearch: (query) => {
    set({ searchQuery: query })
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      searchTimer = null
      get().loadSessions({ reset: true }).catch(() => {})
    }, 180)
  },

  setArchived: (archived) => {
    set({ sessionsArchived: archived })
    get().loadSessions({ reset: true }).catch(() => {})
  },

  selectSession: async (sid, options = {}) => {
    const connId = get().connectionId
    if (!connId) return
    if (!sid) {
      set({ activeSessionId: null })
      storeSession(connId, null)
      return
    }
    set({ activeSessionId: sid })
    storeSession(connId, sid)
    if (!get().transcripts[sid]) {
      useChat.setState((s) => ({ transcripts: { ...s.transcripts, [sid]: { ...emptyTranscript(), loading: true } } }))
    }
    const cached = get().sessionCache[sid]
    if (cached) {
      if (cached.model) set({ modelRef: { providerID: cached.model.providerID, id: cached.model.id || cached.model.modelID, ...(cached.model.variant && cached.model.variant !== "default" ? { variant: cached.model.variant } : {}) } })
      if (cached.agent) set({ agentId: cached.agent })
    }
    get().loadSession(sid, { silent: options.force !== true }).catch(() => {})
    get().loadSessionAux(sid).catch(() => {})
    get().loadChildren(sid).catch(() => {})
  },

  loadSession: async (sid, options = {}) => {
    const connId = get().connectionId
    if (!connId) return
    const state = get()
    const existing = state.transcripts[sid]
    if (!existing) {
      useChat.setState((s) => ({ transcripts: { ...s.transcripts, [sid]: { ...emptyTranscript(), loading: true } } }))
    } else if (!options.silent) {
      useChat.setState((s) => ({ transcripts: { ...s.transcripts, [sid]: { ...existing, loading: !existing.loaded, rev: (existing.rev || 0) + 1 } } }))
    }
    const seq = (messagesRequestSeq[sid] || 0) + 1
    messagesRequestSeq[sid] = seq
    try {
      const [messagesRes, sessionRes] = await Promise.all([
        oc(connId, "GET", "/api/session/" + encodeURIComponent(sid) + "/message", { query: { limit: SESSION_PAGE } }),
        oc(connId, "GET", "/api/session/" + encodeURIComponent(sid)).catch(() => null),
      ])
      if (get().connectionId !== connId || messagesRequestSeq[sid] !== seq) return
      const current = get().transcripts[sid] || emptyTranscript()
      const incoming = sortMessages(messagesRes?.data || [])
      const messages = current.loaded && !options.replace ? mergeTranscriptMessages(current.messages, incoming) : incoming
      const session = sessionRes?.data || get().sessionCache[sid] || null
      const runtime = get().runtime[sid]
      const next: Transcript = {
        ...current,
        messages,
        loaded: true,
        loading: false,
        offline: false,
        error: null,
        busy: Boolean(runtime?.busy) || current.busy,
        olderCursor: (messagesRes?.data || []).length >= SESSION_PAGE ? (messagesRes?.cursor?.next || null) : null,
        hasOlder: (messagesRes?.data || []).length >= SESSION_PAGE && Boolean(messagesRes?.cursor?.next),
        rev: (current.rev || 0) + 1,
      }
      const cache = { ...get().sessionCache }
      if (session) cache[sid] = { ...(cache[sid] || {}), ...session }
      const patch: any = { transcripts: { ...get().transcripts, [sid]: next }, sessionCache: cache }
      if (session) {
        const sessions = get().sessions.slice()
        const index = sessions.findIndex((item) => item.id === sid)
        if (index !== -1) { sessions[index] = { ...sessions[index], ...session }; patch.sessions = sessions }
        if (get().activeSessionId === sid) {
          if (session.model) patch.modelRef = { providerID: session.model.providerID, id: session.model.id || session.model.modelID, ...(session.model.variant && session.model.variant !== "default" ? { variant: session.model.variant } : {}) }
          if (session.agent) patch.agentId = session.agent
        }
      }
      set(patch)
      saveCachedTranscript(connId, sid, messages, session?.title)
    } catch (error: any) {
      if (get().connectionId !== connId || messagesRequestSeq[sid] !== seq) return
      const current = get().transcripts[sid]
      if (!current) return
      const fallback = offlineTranscriptFallback(sid, current, connId, error)
      const patch: any = { transcripts: { ...get().transcripts, [sid]: fallback } }
      if (fallback.offline) {
        const cached = loadCachedTranscript(connId, sid)
        if (cached?.title && get().activeSessionId === sid) {
          const cache = { ...get().sessionCache }
          cache[sid] = { ...(cache[sid] || {}), id: sid, title: cached.title }
          patch.sessionCache = cache
        }
      }
      set(patch)
    }
  },

  loadOlderMessages: async (sid) => {
    const connId = get().connectionId
    const transcript = get().transcripts[sid]
    if (!connId || !transcript || transcript.loadingOlder || !transcript.olderCursor) return
    set({ transcripts: { ...get().transcripts, [sid]: { ...transcript, loadingOlder: true, rev: (transcript.rev || 0) + 1 } } })
    try {
      const response = await oc(connId, "GET", "/api/session/" + encodeURIComponent(sid) + "/message", { query: { limit: SESSION_PAGE, cursor: transcript.olderCursor } })
      if (get().connectionId !== connId) return
      const current = get().transcripts[sid]
      if (!current) return
      const raw = response?.data || []
      const incoming = sortMessages(raw)
      const merged = sortMessages([...incoming, ...current.messages.filter((message: any) => !incoming.some((item: any) => item.id === message.id))])
      const nextCursor = response?.cursor?.next || null
      const hasMore = raw.length >= SESSION_PAGE && Boolean(nextCursor) && nextCursor !== current.olderCursor
      set({
        transcripts: {
          ...get().transcripts,
          [sid]: { ...current, messages: merged, loadingOlder: false, olderCursor: hasMore ? nextCursor : null, hasOlder: hasMore, rev: (current.rev || 0) + 1 },
        },
      })
    } catch (error: any) {
      if (get().connectionId !== connId) return
      const current = get().transcripts[sid]
      if (!current) return
      set({ transcripts: { ...get().transcripts, [sid]: { ...current, loadingOlder: false, error: error?.message || "Could not load older messages", rev: (current.rev || 0) + 1 } } })
    }
  },

  loadSessionAux: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    const safe = async (path: string) => { try { return await oc(connId, "GET", path) } catch { return null } }
    const [inboxRes, permsRes, formsRes] = await Promise.all([
      safe("/api/session/" + encodeURIComponent(sid) + "/inbox"),
      safe("/api/session/" + encodeURIComponent(sid) + "/permission"),
      safe("/api/session/" + encodeURIComponent(sid) + "/form"),
    ])
    if (get().connectionId !== connId) return
    const patch: any = {}
    const transcript = get().transcripts[sid]
    if (inboxRes && Array.isArray(inboxRes.data) && transcript) {
      const inbox = inboxRes.data.map((item: any) => ({ ...item, id: item.id || item.inboxID, time: item.time || { created: Date.now() } }))
      patch.transcripts = { ...get().transcripts, [sid]: { ...transcript, inbox, rev: (transcript.rev || 0) + 1 } }
    }
    if (permsRes && Array.isArray(permsRes.data)) {
      patch.sessionPermissions = { ...get().sessionPermissions, [sid]: permsRes.data }
    }
    if (formsRes && Array.isArray(formsRes.data)) {
      const forms = formsRes.data
      patch.sessionForms = { ...get().sessionForms, [sid]: forms }
    }
    if (Object.keys(patch).length) set(patch)
  },

  loadChildren: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    try {
      const response = await oc(connId, "GET", "/api/session", { query: { parentID: sid, limit: 100, order: "desc" } })
      if (get().connectionId !== connId) return
      const list = Array.isArray(response?.data) ? response.data : []
      const cache = { ...get().sessionCache }
      for (const session of list) cache[session.id] = { ...(cache[session.id] || {}), ...session }
      set({ children: { ...get().children, [sid]: list }, sessionCache: cache })
    } catch { /* children are optional */ }
  },

  loadActive: async () => {
    const connId = get().connectionId
    if (!connId) return
    try {
      const response = await oc(connId, "GET", "/api/session/active")
      if (get().connectionId !== connId) return
      const data = response?.data && typeof response.data === "object" ? response.data : {}
      const activeIds: Record<string, string> = {}
      for (const [sid, value] of Object.entries(data)) activeIds[sid] = (value as any)?.type || "running"
      const runtime = { ...get().runtime }
      for (const sid of Object.keys(activeIds)) runtime[sid] = { ...(runtime[sid] || {}), busy: true, error: null }
      for (const sid of Object.keys(runtime)) if (!activeIds[sid] && runtime[sid]?.busy) runtime[sid] = { ...runtime[sid], busy: false }
      const transcripts = { ...get().transcripts }
      for (const [sid, transcript] of Object.entries(transcripts)) {
        const busy = Boolean(activeIds[sid])
        if (transcript.busy !== busy) transcripts[sid] = { ...transcript, busy, rev: (transcript.rev || 0) + 1 }
      }
      set({ activeIds, runtime, transcripts })
    } catch { /* older servers may lack the route */ }
  },

  loadGlobalPending: async () => {
    const connId = get().connectionId
    if (!connId) return
    const safe = async (path: string) => { try { return await oc(connId, "GET", path) } catch { return null } }
    const [permsRes, formsRes] = await Promise.all([safe("/api/permission/request"), safe("/api/form")])
    if (get().connectionId !== connId) return
    const permissions = { ...get().sessionPermissions }
    const forms = { ...get().sessionForms }
    if (permsRes && Array.isArray(permsRes.data)) {
      const grouped: Record<string, any[]> = {}
      for (const request of permsRes.data) {
        const sid = request.sessionID
        if (!sid) continue
        grouped[sid] = [...(grouped[sid] || []), request]
      }
      // The global listing covers the server's default location; keep session-scoped entries we loaded elsewhere.
      for (const [sid, list] of Object.entries(grouped)) permissions[sid] = list
    }
    if (formsRes && Array.isArray(formsRes.data)) {
      const grouped: Record<string, any[]> = {}
      for (const form of formsRes.data) {
        const sid = form.sessionID
        if (!sid) continue
        grouped[sid] = [...(grouped[sid] || []), form]
      }
      for (const [sid, list] of Object.entries(grouped)) forms[sid] = list
    }
    set({ sessionPermissions: permissions, sessionForms: forms })
  },

  createSession: async (options) => {
    const connId = get().connectionId
    if (!connId) throw new Error("Not connected")
    const body: any = {}
    if (options.directory) body.location = { directory: options.directory }
    if (options.model) body.model = options.model
    if (options.agent) body.agent = options.agent
    if (options.title) body.title = options.title
    const response = await oc(connId, "POST", "/api/session", { body })
    const session = response?.data
    if (!session?.id) throw new Error("The server did not return a session")
    useChat.setState((s) => ({
      sessions: [session, ...s.sessions.filter((item) => item.id !== session.id)],
      sessionCache: { ...s.sessionCache, [session.id]: { ...(s.sessionCache[session.id] || {}), ...session } },
    }))
    if (options.activate !== false) {
      set({ activeSessionId: session.id })
      storeSession(connId, session.id)
    }
    useChat.setState((s) => ({ transcripts: { ...s.transcripts, [session.id]: { ...emptyTranscript(), loaded: true, rev: 1 } } }))
    return session
  },

  sendPrompt: async (sid, payload) => {
    const connId = get().connectionId
    if (!connId) throw new Error("Not connected")
    const body: any = { text: payload.text }
    if (payload.files?.length) body.files = payload.files
    if (payload.delivery) body.delivery = payload.delivery
    if (payload.resume === false) body.resume = false
    if (payload.metadata) body.metadata = payload.metadata
    const response = await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/prompt", { body })
    clearSessionRevert(sid)
    const item = response?.data
    const transcript = get().transcripts[sid]
    if (item && transcript) {
      const inboxItem = { id: item.id || item.inboxID, type: "user", payload: item.payload || { text: payload.text }, delivery: item.delivery || payload.delivery || "steer", time: item.time || { created: Date.now() } }
      const inbox = [...transcript.inbox.filter((entry: any) => entry.id !== inboxItem.id), inboxItem]
      set({ transcripts: { ...get().transcripts, [sid]: { ...transcript, inbox, rev: (transcript.rev || 0) + 1 } } })
    }
    setTimeout(() => { get().loadSessionAux(sid).catch(() => {}) }, 250)
    if (!transcript?.busy) setTimeout(() => scheduleReload(sid, "merge"), 600)
    return item
  },

  interrupt: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/interrupt", { body: {} })
    scheduleReload(sid, "replace")
  },

  compact: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/compact", { body: {} })
  },

  sendCommand: async (sid, payload) => {
    const connId = get().connectionId
    if (!connId) return
    const body: any = { name: payload.name, text: payload.text || "" }
    if (payload.files?.length) body.files = payload.files
    if (payload.delivery) body.delivery = payload.delivery
    await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/command", { body })
    clearSessionRevert(sid)
    setTimeout(() => { get().loadSessionAux(sid).catch(() => {}) }, 250)
    setTimeout(() => scheduleReload(sid, "merge"), 500)
  },

  setModelRef: async (model) => {
    const previous = get().modelRef
    const seq = ++modelRequestSeq
    set({ modelRef: model })
    const sid = get().activeSessionId
    const connId = get().connectionId
    if (!sid || !connId) return
    try {
      await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/model", { body: { model } })
      if (seq !== modelRequestSeq) return
      const cache = { ...get().sessionCache }
      if (cache[sid]) cache[sid] = { ...cache[sid], model }
      set({ sessionCache: cache })
    } catch (error: any) {
      if (seq !== modelRequestSeq) return
      set({ modelRef: previous })
      useApp.getState().toast("error", error?.message || "Could not switch model")
    }
  },

  setAgentId: async (agentId) => {
    const previous = get().agentId
    const seq = ++agentRequestSeq
    set({ agentId })
    const sid = get().activeSessionId
    const connId = get().connectionId
    if (!sid || !connId) return
    try {
      await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/agent", { body: { agent: agentId } })
      if (seq !== agentRequestSeq) return
      const cache = { ...get().sessionCache }
      if (cache[sid]) cache[sid] = { ...cache[sid], agent: agentId }
      set({ sessionCache: cache })
    } catch (error: any) {
      if (seq !== agentRequestSeq) return
      set({ agentId: previous })
      useApp.getState().toast("error", error?.message || "Could not switch agent")
    }
  },

  replyPermission: async (sid, requestID, decision, message) => {
    const connId = get().connectionId
    if (!connId) return
    const list = get().sessionPermissions[sid] || []
    const removed = list.find((item) => item.id === requestID)
    set({ sessionPermissions: { ...get().sessionPermissions, [sid]: list.filter((item) => item.id !== requestID) } })
    try {
      await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/permission/" + encodeURIComponent(requestID) + "/reply", { body: { decision, message: message || null } })
    } catch (error: any) {
      if (removed) set({ sessionPermissions: { ...get().sessionPermissions, [sid]: [...(get().sessionPermissions[sid] || []), removed] } })
      useApp.getState().toast("error", error?.message || "Could not reply to permission")
    }
  },

  replyForm: async (sid, formID, answer) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/form/" + encodeURIComponent(formID) + "/reply", { body: { answer } })
    set({ sessionForms: { ...get().sessionForms, [sid]: (get().sessionForms[sid] || []).filter((item) => item.id !== formID) } })
  },

  cancelForm: async (sid, formID) => {
    const connId = get().connectionId
    if (!connId) return
    try {
      await oc(connId, "DELETE", "/api/session/" + encodeURIComponent(sid) + "/form/" + encodeURIComponent(formID))
    } catch { /* some forms cannot be cancelled */ }
    set({ sessionForms: { ...get().sessionForms, [sid]: (get().sessionForms[sid] || []).filter((item) => item.id !== formID) } })
  },

  cancelInbox: async (sid, inboxID) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "DELETE", "/api/session/" + encodeURIComponent(sid) + "/inbox/" + encodeURIComponent(inboxID))
    const transcript = get().transcripts[sid]
    if (transcript) set({ transcripts: { ...get().transcripts, [sid]: { ...transcript, inbox: transcript.inbox.filter((item: any) => item.id !== inboxID), rev: (transcript.rev || 0) + 1 } } })
  },

  updateInbox: async (sid, inboxID, delivery) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "PATCH", "/api/session/" + encodeURIComponent(sid) + "/inbox/" + encodeURIComponent(inboxID), { body: { delivery } })
    const transcript = get().transcripts[sid]
    if (transcript) set({ transcripts: { ...get().transcripts, [sid]: { ...transcript, inbox: transcript.inbox.map((item: any) => item.id === inboxID ? { ...item, delivery } : item), rev: (transcript.rev || 0) + 1 } } })
  },

  renameSession: async (sid, title) => {
    const connId = get().connectionId
    if (!connId) return
    const trimmed = title.trim()
    if (!trimmed) return
    await oc(connId, "PATCH", "/api/session/" + encodeURIComponent(sid), { body: { title: trimmed } })
    const cache = { ...get().sessionCache }
    cache[sid] = { ...(cache[sid] || {}), title: trimmed }
    set({ sessionCache: cache, sessions: get().sessions.map((session) => session.id === sid ? { ...session, title: trimmed } : session) })
  },

  archiveSession: async (sid, archived) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "PATCH", "/api/session/" + encodeURIComponent(sid), { body: { archived } })
    const now = Date.now()
    const cache = { ...get().sessionCache }
    if (cache[sid]) cache[sid] = { ...cache[sid], time: { ...cache[sid].time, archived: archived ? now : undefined } }
    const archivedView = get().sessionsArchived
    set({
      sessionCache: cache,
      sessions: get().sessions
        .filter((session) => !(archived && session.id === sid))
        .map((session) => session.id === sid ? { ...session, time: { ...session.time, archived: archived ? now : undefined } } : session)
        .filter((session) => !archivedView || Boolean(session.time?.archived)),
    })
    if (archived && get().activeSessionId === sid) { set({ activeSessionId: null }); storeSession(connId, null) }
  },

  deleteSession: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "DELETE", "/api/session/" + encodeURIComponent(sid))
    removeCachedTranscript(connId, sid)
    removeCachedSession(connId, sid)
    const transcripts = { ...get().transcripts }
    delete transcripts[sid]
    const children = { ...get().children }
    delete children[sid]
    const diffs = { ...get().diffs }
    delete diffs[sid]
    const contextUsage = { ...get().contextUsage }
    delete contextUsage[sid]
    const permissions = { ...get().sessionPermissions }
    delete permissions[sid]
    const forms = { ...get().sessionForms }
    delete forms[sid]
    const runtime = { ...get().runtime }
    delete runtime[sid]
    const activeIds = { ...get().activeIds }
    delete activeIds[sid]
    const drafts = { ...get().drafts }
    delete drafts[sid]
    const cache = { ...get().sessionCache }
    delete cache[sid]
    set({ sessions: get().sessions.filter((session) => session.id !== sid), transcripts, children, diffs, contextUsage, sessionPermissions: permissions, sessionForms: forms, runtime, activeIds, drafts, sessionCache: cache })
    if (get().activeSessionId === sid) { set({ activeSessionId: null }); storeSession(connId, null) }
  },

  forkSession: async (sid, before) => {
    const connId = get().connectionId
    if (!connId) return null
    const response = await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/fork", { body: { before: before || null } })
    const session = response?.data
    if (session?.id) {
      set({
        sessions: [session, ...get().sessions.filter((item) => item.id !== session.id)],
        sessionCache: { ...get().sessionCache, [session.id]: { ...(get().sessionCache[session.id] || {}), ...session } },
      })
      get().selectSession(session.id).catch(() => {})
    }
    return session
  },

  stageRevert: async (sid, messageID) => {
    const connId = get().connectionId
    if (!connId) return
    const response = await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/revert/stage", { body: { messageID, files: false } })
    setSessionRevert(sid, response?.data ?? response ?? { messageID })
  },

  commitRevert: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "POST", "/api/session/" + encodeURIComponent(sid) + "/revert/commit", { body: {} })
    setSessionRevert(sid, undefined)
    await get().loadSession(sid, { silent: true, replace: true })
  },

  clearRevert: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    await oc(connId, "DELETE", "/api/session/" + encodeURIComponent(sid) + "/revert")
    setSessionRevert(sid, undefined)
    await get().loadSession(sid, { silent: true, replace: true })
  },

  loadDiff: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    try {
      const response = await oc(connId, "GET", "/api/session/" + encodeURIComponent(sid) + "/diff")
      if (get().connectionId !== connId) return
      set({ diffs: { ...get().diffs, [sid]: response?.data || [] } })
    } catch { /* ignore */ }
  },

  loadContextUsage: async (sid) => {
    const connId = get().connectionId
    if (!connId) return
    try {
      const response = await oc(connId, "GET", "/api/experimental/session/" + encodeURIComponent(sid) + "/context/usage")
      if (get().connectionId !== connId) return
      set({ contextUsage: { ...get().contextUsage, [sid]: response?.data || null } })
    } catch { /* experimental may be unavailable */ }
  },

  setDraft: (key, text) => {
    set({ drafts: { ...get().drafts, [key]: text } })
  },

  patchTranscript: (sid, patch) => {
    const transcript = get().transcripts[sid]
    if (!transcript) return
    set({ transcripts: { ...get().transcripts, [sid]: { ...transcript, ...patch, rev: (transcript.rev || 0) + 1 } } })
  },

  handleEvent: (event) => {
    if (!event || typeof event.type !== "string") return
    pendingEvents.push(event)
    if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flushEvents(set, get) }, 24)
  },
}))

function flushEvents(set: any, get: () => ChatState) {
  if (pendingEvents.length === 0) return
  const events = pendingEvents
  pendingEvents = []
  const state = get()
  const transcripts: Record<string, Transcript> = { ...state.transcripts }
  const changed = new Set<string>()
  const reload = new Map<string, "merge" | "replace">()
  const runtime = { ...state.runtime }
  const activeIds = { ...state.activeIds }
  const permissions: Record<string, any[]> = { ...state.sessionPermissions }
  const forms: Record<string, any[]> = { ...state.sessionForms }
  const sessionCache: Record<string, any> = { ...state.sessionCache }
  let sessions = state.sessions.slice()
  let sessionsDirty = false
  let catalogsDirty = false
  let auxChanged = false
  let activeChanged = false
  let activeCleared = false
  let needWorkspaceLocation = false
  const connId = state.connectionId

  const markReload = (sid: string, mode: "merge" | "replace") => {
    const previous = reload.get(sid)
    if (mode === "replace" || !previous) reload.set(sid, mode)
  }

  const ensureTranscript = (sid: string) => {
    if (transcripts[sid]) return transcripts[sid]
    if (sid !== state.activeSessionId) return null
    const created = { ...emptyTranscript(), loading: true }
    transcripts[sid] = created
    return created
  }

  for (const event of events) {
    const type = event.type
    const data = event.data || {}
    const sid: string | undefined = data.sessionID || (type === "session.deleted" ? data.sessionID : undefined)
    switch (type) {
      case "session.execution.started": {
        if (!sid) break
        runtime[sid] = { ...(runtime[sid] || {}), busy: true, error: null, startedAt: event.created || Date.now() }
        activeIds[sid] = "running"
        activeChanged = true
        const transcript = transcripts[sid]
        if (transcript && transcript.loaded) { applyTranscriptEvent(transcript, event); changed.add(sid) }
        else if (sid === state.activeSessionId) markReload(sid, "merge")
        break
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        if (!sid) break
        runtime[sid] = { ...(runtime[sid] || {}), busy: false, error: type === "session.execution.failed" ? data.error : null }
        delete activeIds[sid]
        activeChanged = true
        const transcript = transcripts[sid]
        if (transcript && transcript.loaded) { applyTranscriptEvent(transcript, event); changed.add(sid) }
        markReload(sid, "replace")
        break
      }
      case "session.idle": {
        if (!sid) break
        runtime[sid] = { ...(runtime[sid] || {}), busy: false }
        delete activeIds[sid]
        activeChanged = true
        const transcript = transcripts[sid]
        if (transcript && transcript.loaded) { applyTranscriptEvent(transcript, event); changed.add(sid) }
        break
      }
      case "session.created":
        sessionsDirty = true
        break
      case "session.renamed": {
        if (!sid) break
        if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], title: data.title }
        sessions = sessions.map((session) => session.id === sid ? { ...session, title: data.title } : session)
        break
      }
      case "session.archived":
      case "session.unarchived":
        if (sid) {
          sessionsDirty = true
          if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], time: { ...(sessionCache[sid].time || {}), archived: type === "session.archived" ? (data.archived || event.created || Date.now()) : undefined } }
          if (type === "session.archived" && state.activeSessionId === sid) activeCleared = true
        }
        break
      case "session.deleted": {
        if (!sid) break
        sessions = sessions.filter((session) => session.id !== sid)
        delete sessionCache[sid]
        delete transcripts[sid]
        delete permissions[sid]
        delete forms[sid]
        delete runtime[sid]
        delete activeIds[sid]
        auxChanged = true
        activeChanged = true
        if (state.activeSessionId === sid) activeCleared = true
        break
      }
      case "session.forked":
        sessionsDirty = true
        break
      case "session.moved":
        sessionsDirty = true
        if (sid) {
          if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], location: data.location, projectID: data.projectID, subpath: data.subpath }
          markReload(sid, "merge")
        }
        break
      case "session.usage.updated": {
        if (!sid) break
        const patch = { cost: data.cost, tokens: data.tokens }
        if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], ...patch }
        sessions = sessions.map((session) => session.id === sid ? { ...session, ...patch } : session)
        break
      }
      case "session.model.selected": {
        if (!sid) break
        if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], model: data.model }
        sessions = sessions.map((session) => session.id === sid ? { ...session, model: data.model } : session)
        break
      }
      case "session.agent.selected": {
        if (!sid) break
        if (sessionCache[sid]) sessionCache[sid] = { ...sessionCache[sid], agent: data.agent }
        sessions = sessions.map((session) => session.id === sid ? { ...session, agent: data.agent } : session)
        break
      }
      case "permission.asked": {
        if (!sid) break
        const list = permissions[sid] || []
        if (!list.some((item) => item.id === data.id)) permissions[sid] = [...list, data]
        auxChanged = true
        genericNotify()
        break
      }
      case "permission.replied": {
        if (!sid) break
        permissions[sid] = (permissions[sid] || []).filter((item) => item.id !== data.requestID)
        auxChanged = true
        break
      }
      case "form.created": {
        const form = data.form
        if (!form?.sessionID) break
        const list = forms[form.sessionID] || []
        if (!list.some((item) => item.id === form.id)) forms[form.sessionID] = [...list, form]
        auxChanged = true
        genericNotify()
        break
      }
      case "form.replied":
      case "form.cancelled": {
        if (!sid) break
        forms[sid] = (forms[sid] || []).filter((item) => item.id !== data.id)
        auxChanged = true
        break
      }
      default:
        break
    }
    if (isCatalogEvent(type)) catalogsDirty = true
    if (isTranscriptEvent(type) && !typesHandledAbove(type)) {
      if (!sid) continue
      const transcript = ensureTranscript(sid)
      if (!transcript) {
        if (sid === state.activeSessionId) markReload(sid, "merge")
        continue
      }
      if (!transcript.loaded) {
        if (sid === state.activeSessionId) markReload(sid, "merge")
        continue
      }
      const previousReload = transcript.reload
      applyTranscriptEvent(transcript, event)
      changed.add(sid)
      if (transcript.reload) {
        transcript.reload = false
        if (type.startsWith("session.revert.") || type.startsWith("session.compaction.") || type === "session.synthetic") markReload(sid, "replace")
        else markReload(sid, "merge")
      }
    }
  }

  const patch: any = {}
  if (changed.size) {
    const next = { ...transcripts }
    for (const sid of changed) {
      const transcript = next[sid]
      if (transcript) next[sid] = { ...transcript, rev: (transcript.rev || 0) + 1 }
    }
    patch.transcripts = next
  }
  if (activeChanged) { patch.runtime = runtime; patch.activeIds = activeIds }
  if (activeCleared) { patch.activeSessionId = null; if (connId) storeSession(connId, null) }
  if (auxChanged) { patch.sessionPermissions = permissions; patch.sessionForms = forms }
  if (Object.keys(sessionCache).length !== Object.keys(state.sessionCache).length || JSON.stringify(Object.keys(sessionCache)) !== JSON.stringify(Object.keys(state.sessionCache))) patch.sessionCache = sessionCache
  else patch.sessionCache = sessionCache
  if (sessions.some((session, index) => session !== state.sessions[index]) || sessions.length !== state.sessions.length) patch.sessions = sessions
  if (Object.keys(patch).length) set(patch)
  if (catalogsDirty) scheduleCatalogsRefresh()
  if (sessionsDirty) scheduleSessionsRefresh()
  for (const [sid, mode] of reload) scheduleReload(sid, mode)
  if (activeCleared && connId) {
    // Nothing else to do; persisted selection was cleared above.
  }
  if (needWorkspaceLocation) get().loadLocation().catch(() => {})
  if (activeChanged) {
    // Keep sidebar and top bar fresh after runs finish.
    if (!sessionsDirty) scheduleSessionsRefresh()
  }
}

function typesHandledAbove(type: string): boolean {
  return type.startsWith("session.execution.") || type === "session.idle"
}

// Runs on the client when the host disappeared and came back; refresh engine status too.
if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    useApp.getState().markOffline(true)
    useApp.getState().refreshHost().catch(() => {})
    if (useChat.getState().connectionId) useChat.getState().resync().catch(() => {})
  })
  window.addEventListener("offline", () => {
    useApp.getState().markOffline(false)
  })
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return
    useApp.getState().refreshHost().catch(() => {})
    if (useChat.getState().connectionId) useChat.getState().resync().catch(() => {})
  })
}
