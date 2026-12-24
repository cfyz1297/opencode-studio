import { readJsonFile, writeJsonAtomic } from "./fsutil.mjs"

export const DEFAULT_SETTINGS = {
  version: 1,
  engine: {
    mode: "auto", // auto: use a working system binary, otherwise install a managed copy
    path: "",
    hostname: "127.0.0.1",
    port: 0, // 0 = ephemeral port picked at launch
    cwd: "",
    autoInstall: true,
    autoStart: true,
    autoRestart: true,
    isolatedHome: false,
    extraArgs: [],
    env: {},
  },
  host: {
    port: 0,
    openBrowser: true,
    publicUrl: "",
    allowedHosts: [],
  },
  lan: {
    enabled: false,
    port: 4780,
  },
  updates: {
    checkOnStart: true,
    autoUpdate: true,
    channel: "latest",
    repository: "anomalyco/opencode",
    termuxRepository: "cfyz1297/opencode-termux",
  },
  backup: {
    lastAt: null,
  },
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function merge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return base
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = base[key]
    if (current && typeof current === "object" && !Array.isArray(current) && value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = merge(current, value)
    } else {
      out[key] = value
    }
  }
  return out
}

export function mergeSettings(base, patch) {
  return merge(clone(base), patch)
}

export function loadSettings(paths) {
  const stored = readJsonFile(paths.settings, {})
  const merged = merge(clone(DEFAULT_SETTINGS), stored)
  return merge(clone(DEFAULT_SETTINGS), sanitizeSettingsPatch(merged))
}

export function saveSettings(paths, settings) {
  writeJsonAtomic(paths.settings, settings, 0o600)
}

export function updateSettings(paths, current, patch) {
  const next = merge(current, patch)
  saveSettings(paths, next)
  return next
}

/** Keeps existing object identity so EngineManager/HostServer always see the latest settings. */
export function applySettingsInPlace(target, next) {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, next)
  return target
}

export function sanitizeSettingsPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return {}
  const out = {}
  const isString = (value, max) => typeof value === "string" && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
  const shortString = (value, max) => typeof value === "string" && value.length <= max
  if (patch.engine && typeof patch.engine === "object" && !Array.isArray(patch.engine)) {
    const src = patch.engine
    const engine = {}
    if (src.mode !== undefined && ["auto", "managed", "system"].includes(src.mode)) engine.mode = src.mode
    if (isString(src.path, 4096)) engine.path = src.path.trim()
    // The managed engine is proxied by Studio; keep it on loopback unless the owner runs a system binary manually.
    if (src.hostname !== undefined && ["127.0.0.1", "::1", "localhost"].includes(src.hostname)) engine.hostname = src.hostname
    if (typeof src.port === "number" && Number.isFinite(src.port)) engine.port = Math.max(0, Math.min(65535, Math.trunc(src.port)))
    if (isString(src.cwd, 4096)) engine.cwd = src.cwd.trim()
    for (const key of ["autoInstall", "autoStart", "autoRestart", "isolatedHome"]) if (typeof src[key] === "boolean") engine[key] = src[key]
    if (src.env && typeof src.env === "object" && !Array.isArray(src.env)) {
      const env = {}
      for (const [k, v] of Object.entries(src.env)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v.length <= 8192) env[k] = v
      }
      engine.env = env
    }
    if (Array.isArray(src.extraArgs)) engine.extraArgs = src.extraArgs.filter((arg) => typeof arg === "string" && arg.length <= 512).slice(0, 32)
    out.engine = engine
  }
  if (patch.host && typeof patch.host === "object" && !Array.isArray(patch.host)) {
    const src = patch.host
    const host = {}
    if (typeof src.port === "number" && Number.isFinite(src.port)) host.port = Math.max(0, Math.min(65535, Math.trunc(src.port)))
    if (typeof src.openBrowser === "boolean") host.openBrowser = src.openBrowser
    if (typeof src.publicUrl === "string") {
      const value = src.publicUrl.trim()
      if (!value) host.publicUrl = ""
      else {
        try {
          const parsed = new URL(value)
          if ((parsed.protocol === "http:" || parsed.protocol === "https:") && value.length <= 2048) host.publicUrl = parsed.origin + parsed.pathname.replace(/\/+$/, "")
        } catch { /* drop invalid URL */ }
      }
    }
    if (Array.isArray(src.allowedHosts)) {
      host.allowedHosts = src.allowedHosts.filter((value) => shortString(value, 255) && /^[A-Za-z0-9.:[\]-]{1,255}$/.test(value.trim())).map((value) => value.trim()).slice(0, 32)
    }
    out.host = host
  }
  if (patch.lan && typeof patch.lan === "object" && !Array.isArray(patch.lan)) {
    const src = patch.lan
    const lan = {}
    if (typeof src.enabled === "boolean") lan.enabled = src.enabled
    if (typeof src.port === "number" && Number.isFinite(src.port)) lan.port = Math.max(1024, Math.min(65535, Math.trunc(src.port)))
    out.lan = lan
  }
  if (patch.updates && typeof patch.updates === "object" && !Array.isArray(patch.updates)) {
    const src = patch.updates
    const updates = {}
    if (typeof src.checkOnStart === "boolean") updates.checkOnStart = src.checkOnStart
    if (typeof src.autoUpdate === "boolean") updates.autoUpdate = src.autoUpdate
    if (typeof src.channel === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(src.channel)) updates.channel = src.channel
    for (const key of ["repository", "termuxRepository"]) {
      if (typeof src[key] === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(src[key])) updates[key] = src[key]
    }
    out.updates = updates
  }
  return out
}
