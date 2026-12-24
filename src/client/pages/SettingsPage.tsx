import React, { useEffect, useMemo, useRef, useState } from "react"
import qrcode from "qrcode-generator"
import {
  Activity, Check, Copy, Download, Globe, HardDrive, Info, KeyRound, Languages, Loader2, LogOut, Palette, RefreshCw, Save, Server, Shield, SlidersHorizontal, Smartphone, Trash2, Upload, Wifi, X,
} from "lucide-react"
import { useApp, useT } from "../appStore"
import { clearOfflineCache, useChat } from "../chatStore"
import { studioJson, studioRaw } from "../api"
import { Badge, Button, ConfirmDialog, Field, IconButton, Switch, Tabs } from "../components/ui"
import { cn, copyText, downloadFile, formatDateTime, formatRelativeTime } from "../util"

const ACCENTS = ["teal", "blue", "violet", "amber", "rose", "green"]
const ACCENT_LABELS: Record<string, string> = { teal: "Teal", blue: "Blue", violet: "Violet", amber: "Amber", rose: "Rose", green: "Green" }

function QrSvg({ text, size = 190 }: { text: string; size?: number }) {
  const svg = useMemo(() => {
    try {
      const qr = qrcode(0, "M")
      qr.addData(text)
      qr.make()
      return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })
    } catch { return "" }
  }, [text])
  if (!svg) return null
  return <div className="qr-box" style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: svg }} />
}

export default function SettingsPage({ navigate }: { navigate: (path: string) => void }) {
  const t = useT()
  const app = useApp()
  const [tab, setTab] = useState("general")
  const settings = app.settings || {}
  const engine = app.engine || {}
  const lan = app.lan || {}
  const [engineForm, setEngineForm] = useState<any>({ path: "", hostname: "127.0.0.1", port: 0, cwd: "", autoInstall: true, autoStart: true, autoRestart: true, isolatedHome: false, envText: "" })
  const [clearEngineEnv, setClearEngineEnv] = useState(false)
  const [hostForm, setHostForm] = useState<any>({ port: 0, publicUrl: "" })
  const [lanPort, setLanPort] = useState(4780)
  const [saving, setSaving] = useState<string | null>(null)
  const [restartingEngine, setRestartingEngine] = useState(false)
  const [backups, setBackups] = useState<any[]>([])
  const [passphrase, setPassphrase] = useState("")
  const [restorePassphrase, setRestorePassphrase] = useState("")
  const [restoreData, setRestoreData] = useState<any | null>(null)
  const [restoreName, setRestoreName] = useState("")
  const [backupBusy, setBackupBusy] = useState<string | null>(null)
  const [pairing, setPairing] = useState<any | null>(null)
  const [pairName, setPairName] = useState("")
  const [devices, setDevices] = useState<any[]>([])
  const [pendingBackupDelete, setPendingBackupDelete] = useState<any | null>(null)
  const [pendingDevice, setPendingDevice] = useState<any | null>(null)
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<any | null>(null)
  const [checking, setChecking] = useState(false)
  const restoreInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!settings.engine) return
    setEngineForm({
      path: settings.engine.path || "",
      hostname: settings.engine.hostname || "127.0.0.1",
      port: settings.engine.port || 0,
      cwd: settings.engine.cwd || "",
      autoInstall: settings.engine.autoInstall !== false,
      autoStart: settings.engine.autoStart !== false,
      autoRestart: settings.engine.autoRestart !== false,
      isolatedHome: Boolean(settings.engine.isolatedHome),
      envText: "",
    })
    setHostForm({ port: settings.host?.port || 0, publicUrl: settings.host?.publicUrl || "" })
    setLanPort(settings.lan?.port || 4780)
    setClearEngineEnv(false)
  }, [settings])

  useEffect(() => {
    if (tab !== "backups") return
    loadBackups().catch(() => {})
  }, [tab])

  useEffect(() => {
    if (tab !== "network") return
    studioJson("/studio/api/lan/devices").then((data) => setDevices(data.devices || [])).catch(() => {})
  }, [tab, lan.enabled])

  const loadBackups = async () => {
    const data = await studioJson("/studio/api/backups")
    setBackups(data.backups || [])
  }

  const saveEngine = async () => {
    setSaving("engine")
    try {
      const env: Record<string, string> = {}
      for (const line of String(engineForm.envText || "").split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith("#")) continue
        const index = trimmed.indexOf("=")
        if (index <= 0) throw new Error("Invalid env line: " + trimmed)
        env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1)
      }
      const enginePatch: any = {
        path: engineForm.path.trim(), hostname: engineForm.hostname, port: Number(engineForm.port) || 0, cwd: engineForm.cwd.trim(),
        autoInstall: engineForm.autoInstall, autoStart: engineForm.autoStart, autoRestart: engineForm.autoRestart, isolatedHome: engineForm.isolatedHome,
      }
      if (engineForm.envText.trim()) enginePatch.env = env
      else if (clearEngineEnv) enginePatch.env = {}
      await app.saveSettings({ engine: enginePatch })
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setSaving(null) }
  }

  const saveHost = async () => {
    setSaving("host")
    try {
      await app.saveSettings({ host: { port: Number(hostForm.port) || 0, publicUrl: hostForm.publicUrl.trim() } })
    } catch { /* toast handled */ } finally { setSaving(null) }
  }

  const toggleLan = async (enabled: boolean) => {
    setSaving("lan")
    try {
      if (enabled) await studioJson("/studio/api/lan/enable", { method: "POST", body: {} })
      else await studioJson("/studio/api/lan/disable", { method: "POST", body: {} })
      await app.loadBootstrap()
      setSaving(null)
    } catch (error: any) { app.toast("error", error?.message || "Failed"); setSaving(null) }
  }

  const saveLanPort = async () => {
    setSaving("lan")
    try {
      await app.saveSettings({ lan: { port: Number(lanPort) || 4780 } })
      await app.loadBootstrap()
    } catch { /* ignore */ } finally { setSaving(null) }
  }

  const createPairing = async () => {
    try {
      const result = await studioJson("/studio/api/lan/pair", { method: "POST", body: { name: pairName.trim() || undefined } })
      setPairing(result)
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  const refreshDevices = async () => {
    try { const data = await studioJson("/studio/api/lan/devices"); setDevices(data.devices || []) } catch { /* ignore */ }
  }

  const revokeDevice = async (id: string) => {
    try { await studioJson("/studio/api/lan/devices/" + encodeURIComponent(id), { method: "DELETE" }); refreshDevices(); app.toast("success", t("Device revoked")) } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  const downloadBackup = async (backup: any) => {
    try {
      const response = await studioRaw("/studio/api/backups/" + encodeURIComponent(backup.name) + "/download")
      const blob = await response.blob()
      downloadFile(backup.name, blob, blob.type || "application/json")
    } catch (error: any) { app.toast("error", error?.message || t("Failed")) }
  }

  const createBackup = async () => {
    if (passphrase.length < 8) { app.toast("error", t("Backup passphrase (min. 8 characters)")); return }
    setBackupBusy("create")
    try {
      await studioJson("/studio/api/backups", { method: "POST", body: { passphrase } })
      setPassphrase("")
      await loadBackups()
      app.toast("success", t("Backup created"))
    } catch (error: any) { app.toast("error", error?.message || t("Backup failed")) } finally { setBackupBusy(null) }
  }

  const pickRestore = async (file: File) => {
    if (file.size > 32 * 1024 * 1024) { app.toast("error", t("Backup file is too large")); return }
    setRestoreData(null); setRestoreName(""); setRestorePassphrase("")
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid backup")
      setRestoreData(parsed)
      setRestoreName(file.name)
    } catch { app.toast("error", t("Backup failed")) }
  }

  const restore = async () => {
    if (!restoreData || !restorePassphrase) return
    setBackupBusy("restore")
    try {
      await studioJson("/studio/api/backups/restore", { method: "POST", body: { data: restoreData, passphrase: restorePassphrase } })
      setRestoreData(null); setRestoreName(""); setRestorePassphrase("")
      await app.loadBootstrap()
      await useChat.getState().setConnection(useApp.getState().activeConnectionId).catch(() => {})
      app.toast("success", t("Backup restored"))
    } catch (error: any) { app.toast("error", error?.message || t("Backup failed")) } finally { setBackupBusy(null) }
  }

  const requestNotifications = async () => {
    if (typeof Notification === "undefined") { app.toast("info", t("Notifications are not supported in this browser")); return }
    try {
      const permission = await Notification.requestPermission()
      if (permission === "granted") { app.setPrefs({ notifications: true }); app.toast("success", t("Saved")) }
      else app.toast("info", t("Notifications were not allowed"))
    } catch { app.toast("error", t("Something went wrong")) }
  }

  const checkUpdate = async () => {
    setChecking(true)
    try { setUpdateInfo(await studioJson("/studio/api/host/update/check")) } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setChecking(false) }
  }

  const androidBridge = typeof window !== "undefined" ? (window as any).OpenCodeStudioAndroid : null
  const notificationsSupported = typeof Notification !== "undefined" && !androidBridge
  const coarsePointer = typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches)

  const tabs = [
    { id: "general", label: t("General"), icon: <SlidersHorizontal size={14} /> },
    { id: "appearance", label: t("Appearance"), icon: <Palette size={14} /> },
    { id: "engine", label: t("Engine"), icon: <Server size={14} /> },
    { id: "network", label: t("Network & LAN"), icon: <Wifi size={14} /> },
    { id: "backups", label: t("Backups"), icon: <HardDrive size={14} /> },
    { id: "about", label: t("About"), icon: <Info size={14} /> },
  ]

  return (
    <div className="page">
      <div className="page-header"><div><h1>{t("Settings")}</h1><p className="muted">{t("Self-contained OpenCode host and web client")}</p></div></div>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      <div className="settings-body">
        {tab === "general" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3>{t("Language")}</h3>
              <Field>
                <select aria-label={t("Language")} value={app.prefs.language} onChange={(event) => app.setPrefs({ language: event.target.value as any })}>
                  <option value="ru">Русский</option>
                  <option value="en">English</option>
                </select>
              </Field>
            </div>
            <div className="card settings-card">
              <h3>{t("Composer")}</h3>
              <div className="setting-row"><span>{t("Enter to send")}</span><Switch checked={app.prefs.enterToSend} onChange={(value: boolean) => app.setPrefs({ enterToSend: value })} /></div>
              <div className="setting-row"><span>{t("Show timestamps")}</span><Switch checked={app.prefs.timestamps} onChange={(value: boolean) => app.setPrefs({ timestamps: value })} /></div>
              <p className="muted small">{t("When off, Ctrl+Enter / ⌘+Enter sends and Enter adds a new line.")}</p>
            </div>
            {notificationsSupported ? (
              <div className="card settings-card">
                <h3>{t("Desktop notifications")}</h3>
                <p className="muted small">{t("Notify about permission requests and questions when this tab is in the background. Notification text stays generic.")}</p>
                <div className="setting-row"><span>{t("Enable notifications")}</span>{app.prefs.notifications && Notification.permission === "granted" ? <Badge tone="good">{t("Enabled")}</Badge> : <Button size="sm" variant="default" onClick={requestNotifications}>{t("Enable notifications")}</Button>}</div>
              </div>
            ) : null}
            <div className="card settings-card">
              <h3>{t("Session")}</h3>
              <div className="setting-row"><span className="muted small">{t("You are signed in to this host.")}</span><Button size="sm" variant="ghost" onClick={() => setLogoutOpen(true)}><LogOut size={14} />{t("Sign out")}</Button></div>
            </div>
            {!coarsePointer ? (
              <div className="card settings-card">
                <h3>{t("Keyboard shortcuts")}</h3>
                <div className="shortcut-list">
                  <div><kbd>Ctrl/⌘ K</kbd><span>{t("Command palette")}</span></div>
                  <div><kbd>Ctrl/⌘ B</kbd><span>{t("Toggle sidebar")}</span></div>
                  <div><kbd>Ctrl/⌘ ,</kbd><span>{t("Go to settings")}</span></div>
                  <div><kbd>{app.prefs.enterToSend ? "Enter" : "Ctrl/⌘ Enter"}</kbd><span>{t("Send message")}</span></div>
                  <div><kbd>{app.prefs.enterToSend ? "Shift Enter" : "Enter"}</kbd><span>{t("New line")}</span></div>
                  <div><kbd>/</kbd><span>{t("Commands")}</span></div>
                  <div><kbd>@</kbd><span>{t("Mention a file")}</span></div>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === "appearance" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3>{t("Theme")}</h3>
              <div className="segmented theme-segmented">
                {["system", "dark", "light"].map((value) => (
                  <button key={value} type="button" className={cn("segment", app.prefs.theme === value && "is-active")} onClick={() => app.setPrefs({ theme: value as any })}>{t(value === "system" ? "System" : value === "dark" ? "Dark" : "Light")}</button>
                ))}
              </div>
            </div>
            <div className="card settings-card">
              <h3>{t("Accent color")}</h3>
              <div className="accent-swatches">
                {ACCENTS.map((accent) => (
                  <button key={accent} type="button" className="accent-swatch-item" aria-label={t(ACCENT_LABELS[accent])} title={t(ACCENT_LABELS[accent])} onClick={() => app.setPrefs({ accent })}>
                    <span className={cn("accent-swatch", "accent-" + accent, app.prefs.accent === accent && "is-active")}>{app.prefs.accent === accent ? <Check size={15} /> : null}</span>
                    <span className="accent-swatch-label">{t(ACCENT_LABELS[accent])}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="card settings-card">
              <h3>{t("Density")}</h3>
              <div className="segmented">
                <button type="button" className={cn("segment", app.prefs.density === "comfortable" && "is-active")} onClick={() => app.setPrefs({ density: "comfortable" })}>{t("Comfortable")}</button>
                <button type="button" className={cn("segment", app.prefs.density === "compact" && "is-active")} onClick={() => app.setPrefs({ density: "compact" })}>{t("Compact")}</button>
              </div>
              <Field label={t("Font size")} hint={app.prefs.fontSize + "px"}>
                <input type="range" min={12} max={18} step={1} value={app.prefs.fontSize} onChange={(event) => app.setPrefs({ fontSize: Number(event.target.value) })} />
              </Field>
              <div className="setting-row"><span>{t("Reduce motion")}</span><Switch checked={app.prefs.reduceMotion} onChange={(value: boolean) => app.setPrefs({ reduceMotion: value })} /></div>
            </div>
          </div>
        ) : null}

        {tab === "engine" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3>{t("Engine settings")}</h3>
              <div className="engine-status-line"><span className={cn("status-dot", engine.state === "running" ? "ok" : engine.state === "starting" ? "warn" : "bad")} /><span>{engine.state === "running" ? t("Engine is running") + " · OpenCode " + (engine.version || "") : engine.state === "starting" ? t("Engine is starting…") : t("Engine is stopped")}</span></div>
              <Field label={t("Engine path (optional)")} hint={t("Empty = automatic (managed download, PATH, ~/.opencode/bin, Termux). A configured path must point to OpenCode 2.")}>
                <input value={engineForm.path} onChange={(event) => setEngineForm({ ...engineForm, path: event.target.value })} placeholder="/usr/local/bin/opencode" spellCheck={false} />
              </Field>
              <div className="form-row">
                <Field label={t("Hostname")}><select value={engineForm.hostname} onChange={(event) => setEngineForm({ ...engineForm, hostname: event.target.value })}><option value="127.0.0.1">{t("127.0.0.1 (loopback only)")}</option><option value="::1">{t("::1 (loopback only)")}</option></select></Field>
                <Field label={t("Port (0 = auto)")}><input type="number" inputMode="numeric" min={0} max={65535} value={engineForm.port} onChange={(event) => setEngineForm({ ...engineForm, port: Number(event.target.value) })} /></Field>
              </div>
              <Field label={t("Working directory")} hint={t("Optional. Defaults to the user home directory.")}><input value={engineForm.cwd} onChange={(event) => setEngineForm({ ...engineForm, cwd: event.target.value })} placeholder="/home/me/projects" spellCheck={false} /></Field>
              <div className="setting-row"><span>{t("Start automatically")}</span><Switch checked={engineForm.autoStart} onChange={(value: boolean) => setEngineForm({ ...engineForm, autoStart: value })} /></div>
              <div className="setting-row"><span>{t("Auto-install when missing")}</span><Switch checked={engineForm.autoInstall} onChange={(value: boolean) => setEngineForm({ ...engineForm, autoInstall: value })} /></div>
              <div className="setting-row"><span>{t("Auto-restart on crash")}</span><Switch checked={engineForm.autoRestart} onChange={(value: boolean) => setEngineForm({ ...engineForm, autoRestart: value })} /></div>
              <div className="setting-row"><span>{t("Use isolated data directory")}</span><Switch checked={engineForm.isolatedHome} onChange={(value: boolean) => setEngineForm({ ...engineForm, isolatedHome: value })} /></div>
              <p className="muted small">{t("Isolated mode keeps sessions, providers and config inside the studio data directory instead of the shared OpenCode home (~/.local/share/opencode, ~/.config/opencode).")}</p>
              <Field label={t("Environment variables (KEY=value per line)")} hint={t("Existing keys on the host: {keys}. Filling this replaces the stored engine env.", { keys: (settings.engine?.envKeys || []).join(", ") || t("None") })}>
                <textarea rows={3} value={engineForm.envText} onChange={(event) => setEngineForm({ ...engineForm, envText: event.target.value })} placeholder="ANTHROPIC_API_KEY=...&#10;OPENCODE_CONFIG=/path/opencode.json" spellCheck={false} />
              </Field>
              {(settings.engine?.envKeys || []).length > 0 ? (
                <div className="setting-row"><span>{t("Clear saved environment variables")}</span><Switch checked={clearEngineEnv} onChange={(value: boolean) => setClearEngineEnv(value)} label={t("Clear saved environment variables")} /></div>
              ) : null}
              <div className="modal-actions-row">
                <Button variant="primary" busy={saving === "engine"} onClick={saveEngine}><Save size={14} />{t("Save")}</Button>
                <Button variant="ghost" busy={restartingEngine} onClick={async () => { if (restartingEngine) return; setRestartingEngine(true); try { await app.hostAction("restart") } finally { setRestartingEngine(false) } }}><RefreshCw size={14} />{t("Restart engine")}</Button>
                <Button variant="ghost" onClick={() => navigate("/connections")}><Server size={14} />{t("Connections")}</Button>
              </div>
              <p className="muted small">{t("Settings apply after restarting the local engine. Provider API keys can also be stored in OpenCode through the Models page.")}</p>
            </div>
          </div>
        ) : null}

        {tab === "network" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3>{t("Host settings")}</h3>
              <div className="form-row">
                <Field label={t("Host port (restart required)")} hint={t("0 = ephemeral. Restart the studio host to change.")}><input type="number" inputMode="numeric" min={0} max={65535} value={hostForm.port} onChange={(event) => setHostForm({ ...hostForm, port: Number(event.target.value) })} /></Field>
                <Field label={t("Public URL (optional, for links behind a reverse proxy)")}><input value={hostForm.publicUrl} onChange={(event) => setHostForm({ ...hostForm, publicUrl: event.target.value })} placeholder="https://studio.example.com" /></Field>
              </div>
              <div className="modal-actions-row"><Button variant="primary" busy={saving === "host"} onClick={saveHost}><Save size={14} />{t("Save")}</Button></div>
            </div>
            <div className="card settings-card">
              <h3><Globe size={16} /> {t("LAN access")}</h3>
              <p className="muted small">{t("Allow paired devices on the local network over HTTPS.")}</p>
              <div className="setting-row">
                <span className={cn("status-dot", lan.listening ? "ok" : "bad")} />
                <span className="grow">{lan.listening ? t("LAN is listening") + " · " + lan.url : t("LAN is off")}</span>
                <Switch checked={Boolean(settings.lan?.enabled)} disabled={saving === "lan"} onChange={toggleLan} label={t("LAN access")} />
              </div>
              {lan.error ? <div className="error-banner">{lan.error}</div> : null}
              <div className="form-row">
                <Field label={t("LAN port")}><input type="number" inputMode="numeric" min={1024} max={65535} value={lanPort} onChange={(event) => setLanPort(Number(event.target.value))} /></Field>
                <div className="field align-end"><Button variant="default" busy={saving === "lan"} onClick={saveLanPort}>{t("Save")}</Button></div>
              </div>
              <p className="muted small">{t("Pairing link is valid for 5 minutes and works once. The browser will warn about the self-signed certificate the first time.")}</p>
              {lan.listening ? (
                <>
                  <div className="form-row">
                    <Field label={t("Pair a device")}><input value={pairName} onChange={(event) => setPairName(event.target.value)} placeholder="Phone browser" /></Field>
                    <div className="field align-end"><Button variant="primary" onClick={createPairing}><Smartphone size={14} />{t("Create one-time pairing link")}</Button></div>
                  </div>
                  {pairing ? (
                    <div className="pairing-box">
                      {pairing.link ? <QrSvg text={pairing.link} /> : null}
                      <div className="pairing-links">
                        {(pairing.links || []).map((link: string) => (
                          <div key={link} className="pairing-link-row"><code>{link}</code><button type="button" className="icon-btn" aria-label={t("Copy link")} title={t("Copy link")} onClick={() => copyText(link).then((ok) => { if (ok) app.toast("success", t("Copied")) })}><Copy size={15} /></button></div>
                        ))}
                        <span className="muted small">{t("Expires in 5 minutes · single use")}</span>
                      </div>
                    </div>
                  ) : null}
                  <h4>{t("Paired devices")}</h4>
                  {devices.length === 0 ? <div className="muted small">{t("No paired devices")}</div> : null}
                  {devices.map((device) => (
                    <div key={device.id} className="device-row">
                      <div className="grow"><div>{device.name}</div><div className="muted small">{device.ip} · {t("Last run")}: {formatRelativeTime(device.lastSeenAt, Date.now(), app.prefs.language)}</div></div>
                      <Button size="sm" variant="ghost" onClick={() => setPendingDevice(device)}>{t("Revoke")}</Button>
                    </div>
                  ))}
                  <Button size="sm" variant="ghost" onClick={refreshDevices}><RefreshCw size={13} />{t("Refresh")}</Button>
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === "backups" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3><HardDrive size={16} /> {t("Backups")}</h3>
              <p className="muted small">{t("Encrypted backups contain app settings and server connections, including passwords. Keep the passphrase safe: it cannot be recovered.")}</p>
              <Field label={t("Backup passphrase (min. 8 characters)")}><input type="password" value={passphrase} disabled={backupBusy === "create"} onChange={(event) => setPassphrase(event.target.value)} autoComplete="new-password" /></Field>
              <div className="modal-actions-row"><Button variant="primary" busy={backupBusy === "create"} disabled={passphrase.length < 8} onClick={createBackup}><Save size={14} />{t("Create backup")}</Button></div>
              <div className="backup-list">
                {backups.length === 0 ? <div className="muted small">{t("No backups yet")}</div> : null}
                {backups.map((backup) => (
                  <div key={backup.name} className="backup-row">
                    <div className="grow"><div className="mono small">{backup.name}</div><div className="muted small">{formatDateTime(backup.modifiedAt, app.prefs.language)} · {Math.round(backup.sizeBytes / 1024)} KB</div></div>
                    <button type="button" className="icon-btn" onClick={() => downloadBackup(backup)} title={t("Download")} aria-label={t("Download")}><Download size={15} /></button>
                    <IconButton label={t("Delete")} onClick={() => setPendingBackupDelete(backup)}><Trash2 size={15} /></IconButton>
                  </div>
                ))}
              </div>
            </div>
            <div className="card settings-card">
              <h3><Upload size={16} /> {t("Restore from file")}</h3>
              <input ref={restoreInputRef} type="file" accept=".json,application/json" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) pickRestore(file); event.target.value = "" }} />
              <div className="modal-actions-row"><Button variant="default" disabled={backupBusy === "restore"} onClick={() => restoreInputRef.current?.click()}><Upload size={14} />{restoreName || t("Restore from file")}</Button></div>
              {restoreData ? (
                <>
                  <Field label={t("Backup passphrase (min. 8 characters)")}><input type="password" value={restorePassphrase} disabled={backupBusy === "restore"} onChange={(event) => setRestorePassphrase(event.target.value)} autoComplete="off" /></Field>
                  <div className="modal-actions-row"><Button variant="primary" busy={backupBusy === "restore"} disabled={restorePassphrase.length < 8} onClick={restore}><Upload size={14} />{t("Restore")}</Button><Button variant="ghost" disabled={backupBusy === "restore"} onClick={() => { setRestoreData(null); setRestoreName(""); setRestorePassphrase("") }}>{t("Cancel")}</Button></div>
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === "about" ? (
          <div className="settings-grid">
            <div className="card settings-card">
              <h3>OpenCode Studio</h3>
              <div className="info-row"><span className="info-label">{t("App version")}</span><span className="info-value">{app.boot?.app?.version || "—"}</span></div>
              <div className="info-row"><span className="info-label">{t("Host")}</span><span className="info-value">{location.host}</span></div>
              <div className="info-row"><span className="info-label">OpenCode</span><span className="info-value">{engine.version || "—"} ({t(engine.state || "stopped")})</span></div>
              <div className="setting-row">
                <span className="grow"><strong>{t("Auto-update OpenCode")}</strong><div className="muted small">{t("Automatically download and install new OpenCode releases in the background while no session is running.")}</div></span>
                <Switch checked={Boolean(settings.updates?.autoUpdate)} onChange={(value: boolean) => { app.saveSettings({ updates: { autoUpdate: value } }).catch(() => {}) }} label={t("Auto-update OpenCode")} />
              </div>
              <div className="muted small">{t("Updates are checked after start and every 6 hours.")}</div>
              <div className="info-row"><span className="info-label">{t("License")}</span><span className="info-value">MIT</span></div>
              <p className="muted small">{t("A local host and web client for OpenCode. OpenCode is a separate MIT-licensed project; this app talks to its HTTP API and does not send telemetry.")}</p>
              <div className="modal-actions-row">
                <Button size="sm" variant="ghost" onClick={checkUpdate} busy={checking}><RefreshCw size={13} />{t("Check for updates")}</Button>
                {updateInfo?.updateAvailable ? <Button size="sm" variant="primary" onClick={() => app.hostAction("update")}><Download size={13} />{t("Update OpenCode")}</Button> : null}
              </div>
              {updateInfo ? <div className="muted small">{updateInfo.updateAvailable ? t("Update available") + ": " + updateInfo.latest : t("Up to date") + " · " + (updateInfo.current || "")}</div> : null}
            </div>
            <div className="card settings-card">
              <h3><Shield size={16} /> {t("Security")}</h3>
              <ul className="plain-list">
                <li>{t("The host listens on loopback only unless you explicitly enable LAN access over HTTPS.")}</li>
                <li>{t("Browsers sign in with one-time codes exchanged for an HttpOnly, SameSite=Strict session cookie.")}</li>
                <li>{t("Server passwords are encrypted at rest with a per-install key and never sent back to the browser.")}</li>
                <li>{t("Diagnostics redact headers, tokens, keys and passwords before export.")}</li>
              </ul>
            </div>
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={Boolean(pendingBackupDelete)}
        title={t("Delete")}
        body={pendingBackupDelete?.name}
        confirmLabel={t("Delete")}
        danger
        onCancel={() => setPendingBackupDelete(null)}
        onConfirm={async () => {
          const target = pendingBackupDelete
          setPendingBackupDelete(null)
          if (!target) return
          try { await studioJson("/studio/api/backups/" + encodeURIComponent(target.name), { method: "DELETE" }); loadBackups() } catch (error: any) { app.toast("error", error?.message || "Failed") }
        }}
      />
      <ConfirmDialog
        open={logoutOpen}
        title={t("Sign out")}
        body={t("Are you sure?")}
        confirmLabel={t("Sign out")}
        danger
        onCancel={() => setLogoutOpen(false)}
        onConfirm={async () => { setLogoutOpen(false); useChat.getState().disconnect(); clearOfflineCache(); await app.logout() }}
      />
      <ConfirmDialog
        open={Boolean(pendingDevice)}
        title={t("Revoke")}
        body={pendingDevice ? pendingDevice.name : ""}
        confirmLabel={t("Revoke")}
        danger
        onCancel={() => setPendingDevice(null)}
        onConfirm={async () => { const device = pendingDevice; setPendingDevice(null); if (device) await revokeDevice(device.id) }}
      />
    </div>
  )
}
