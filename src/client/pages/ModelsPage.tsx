import React, { useEffect, useMemo, useRef, useState } from "react"
import {
  Boxes, Check, ChevronDown, ChevronRight, Code2, ExternalLink, Eye, EyeOff, FileJson, KeyRound, Loader2, Plus, RefreshCw, Save, Search, Server, ShieldCheck, Star, Trash2, X,
} from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc, studioJson } from "../api"
import { Badge, Button, ConfirmDialog, CopyButton, EmptyState, Field, IconButton, Modal, Spinner } from "../components/ui"
import { cn, formatNumber, openExternalUrl } from "../util"
import { connectMethodsForIntegration } from "../../shared/provider-auth.mjs"

function methodLabel(method: any, t: (key: string) => string): string {
  switch (method.type) {
    case "key": return method.label ? t(method.label) : t("API key")
    case "oauth": return method.label ? t(method.label) : t("Sign in with browser")
    case "env": return t("Environment variable")
    case "external": return method.label || t("External")
    case "command": return method.label || t("Command")
    default: return method.type
  }
}

function MethodForm({ fields, value, onChange }: { fields: any[]; value: Record<string, any>; onChange: (next: Record<string, any>) => void }) {
  const t = useT()
  if (!Array.isArray(fields) || fields.length === 0) return null
  return (
    <div className="form-stack">
      {fields.map((field) => {
        if (field.type === "boolean") {
          return <label key={field.key} className="check-line"><input type="checkbox" checked={Boolean(value[field.key])} onChange={(event) => onChange({ ...value, [field.key]: event.target.checked })} /><span>{field.title || field.key}</span></label>
        }
        if (field.type === "multiselect") {
          const selected: string[] = Array.isArray(value[field.key]) ? value[field.key] : []
          return (
            <Field key={field.key} label={field.title || field.key} hint={field.description}>
              <div className="provider-chips">
                {(field.options || []).map((option: any) => (
                  <button key={option.value} type="button" className={cn("chip", selected.includes(option.value) && "is-active")} onClick={() => onChange({ ...value, [field.key]: selected.includes(option.value) ? selected.filter((item) => item !== option.value) : [...selected, option.value] })}>{option.label}</button>
                ))}
              </div>
            </Field>
          )
        }
        return (
          <Field key={field.key} label={(field.title || field.key) + (field.required ? " *" : "")} hint={field.description}>
            <input
              type={/key|secret|token|password/i.test(field.key) || field.format === "password" ? "password" : field.type === "number" || field.type === "integer" ? "number" : "text"}
              value={value[field.key] ?? field.default ?? ""}
              placeholder={field.placeholder || ""}
              onChange={(event) => onChange({ ...value, [field.key]: field.type === "number" || field.type === "integer" ? Number(event.target.value) : event.target.value })}
              autoComplete="off"
            />
          </Field>
        )
      })}
    </div>
  )
}

export default function ModelsPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const isLocal = app.activeConnectionId === "local"
  const [integrations, setIntegrations] = useState<any[]>([])
  const [credentials, setCredentials] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState("")
  const [connectTarget, setConnectTarget] = useState<any | null>(null)
  const [method, setMethod] = useState<any | null>(null)
  const [connectForm, setConnectForm] = useState<Record<string, any>>({})
  const [keyValue, setKeyValue] = useState("")
  const [labelValue, setLabelValue] = useState("")
  const [connectBusy, setConnectBusy] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [oauthAttempt, setOauthAttempt] = useState<any | null>(null)
  const [oauthCode, setOauthCode] = useState("")
  const [oauthStatus, setOauthStatus] = useState<string>("")
  const [commandAttempt, setCommandAttempt] = useState<any | null>(null)
  const [commandStatus, setCommandStatus] = useState<string>("")
  const [configOpen, setConfigOpen] = useState(false)
  const [configText, setConfigText] = useState("")
  const [configPath, setConfigPath] = useState("")
  const [configBusy, setConfigBusy] = useState(false)
  const [modelSearch, setModelSearch] = useState("")
  const [showAllModels, setShowAllModels] = useState(false)
  const [showAllProviders, setShowAllProviders] = useState(false)
  const [defaultInfo, setDefaultInfo] = useState<any | null>(null)
  const [pendingCredential, setPendingCredential] = useState<any | null>(null)

  const load = async () => {
    if (!connId) return
    setLoading(true)
    try {
      const [integrationRes, credentialRes, defaultRes] = await Promise.all([
        oc(connId, "GET", "/api/integration"),
        oc(connId, "GET", "/api/credential").catch(() => null),
        oc(connId, "GET", "/api/model/default").catch(() => null),
      ])
      setIntegrations(Array.isArray(integrationRes?.data) ? integrationRes.data : [])
      setCredentials(Array.isArray(credentialRes?.data) ? credentialRes.data : [])
      setDefaultInfo(defaultRes?.data || null)
    } catch (error: any) {
      app.toast("error", error?.message || "Failed")
    } finally { setLoading(false) }
  }

  useEffect(() => { load(); chat.loadCatalogs().catch(() => {}) }, [connId])

  const connectedIDs = useMemo(() => new Set([...credentials.map((credential) => credential.integrationID), ...integrations.filter((item) => item.connections?.length).map((item) => item.id)]), [credentials, integrations])
  const configuredIDs = useMemo(() => new Set(chat.models.map((model: any) => model.providerID).filter(Boolean)), [chat.models])
  const filteredIntegrations = useMemo(() => {
    const search = query.trim().toLowerCase()
    return integrations
      .filter((item) => !search || (item.name || "").toLowerCase().includes(search) || item.id.toLowerCase().includes(search))
      .slice()
      .sort((a, b) => {
        const activeA = connectedIDs.has(a.id) || configuredIDs.has(a.id) ? 0 : 1
        const activeB = connectedIDs.has(b.id) || configuredIDs.has(b.id) ? 0 : 1
        if (activeA !== activeB) return activeA - activeB
        return (a.name || a.id).localeCompare(b.name || b.id)
      })
  }, [integrations, query, connectedIDs, configuredIDs])

  const filteredModels = useMemo(() => {
    const search = modelSearch.trim().toLowerCase()
    return chat.models
      .filter((model) => showAllModels || (model.enabled !== false && (!model.type || model.type === "chat")))
      .filter((model) => !search || (model.name || "").toLowerCase().includes(search) || (model.id || "").toLowerCase().includes(search) || model.providerID.toLowerCase().includes(search))
      .slice(0, 300)
  }, [chat.models, modelSearch, showAllModels])

  const openConnect = (integration: any, selectedMethod?: any) => {
    setConnectTarget(integration)
    setConnectError(null)
    setKeyValue(""); setLabelValue(""); setConnectForm({})
    setOauthAttempt(null); setOauthCode(""); setOauthStatus("")
    setCommandAttempt(null); setCommandStatus("")
    const methods = connectMethodsForIntegration(integration, integrations)
    const nextMethod = selectedMethod || methods.find((item: any) => item.type === "key" || item.type === "oauth") || methods[0] || null
    setMethod(nextMethod)
  }

  const closeConnect = () => {
    if (oauthAttempt && connectTarget && connId) oc(connId, "DELETE", "/api/integration/" + encodeURIComponent(oauthAttempt._integrationID || connectTarget.id) + "/connect/oauth/" + encodeURIComponent(oauthAttempt.attemptID)).catch(() => {})
    setConnectTarget(null); setMethod(null); setOauthAttempt(null); setCommandAttempt(null); setConnectError(null); setOauthStatus(""); setCommandStatus("")
  }

  const refreshAfterConnect = async () => { await load(); await chat.loadCatalogs().catch(() => {}) }

  const submitKey = async () => {
    if (!connId || !connectTarget || !method) return
    const key = keyValue || connectForm.key || ""
    if (!key && !(method.form || []).length) { setConnectError(t("Enter API key")); return }
    setConnectBusy(true); setConnectError(null)
    try {
      const body: any = { key, label: labelValue.trim() || null }
      if ((method.form || []).length) body.answer = connectForm
      await oc(connId, "POST", "/api/integration/" + encodeURIComponent(connectTarget.id) + "/connect/key", { body })
      app.toast("success", t("API key saved"))
      await refreshAfterConnect()
      setConnectTarget(null); setMethod(null)
    } catch (error: any) { setConnectError(error?.message || t("Failed to connect provider")) } finally { setConnectBusy(false) }
  }

  const startOAuth = async () => {
    if (!connId || !connectTarget || !method) return
    setConnectBusy(true); setConnectError(null)
    try {
      const targetID = method.integrationID || connectTarget.id
      const body: any = { methodID: method.id, label: labelValue.trim() || null }
      if ((method.form || []).length) body.answer = connectForm
      const response = await oc(connId, "POST", "/api/integration/" + encodeURIComponent(targetID) + "/connect/oauth", { body })
      const attempt = response?.data
      if (attempt?.attemptID) {
        setOauthAttempt({ ...attempt, _integrationID: targetID }); setOauthStatus("pending")
        if (attempt.url) openExternalUrl(attempt.url)
      } else { setConnectError("The server did not return a sign-in attempt") }
    } catch (error: any) { setConnectError(error?.message || t("Failed to connect provider")) } finally { setConnectBusy(false) }
  }

  useEffect(() => {
    if (!oauthAttempt || !connId || !connectTarget) return
    let cancelled = false
    const poll = async () => {
      try {
        const targetID = oauthAttempt._integrationID || connectTarget.id
        const response = await oc(connId, "GET", "/api/integration/" + encodeURIComponent(targetID) + "/connect/oauth/" + encodeURIComponent(oauthAttempt.attemptID))
        if (cancelled) return
        const attempt = response?.data || response
        const status = String(attempt?.status?.type || attempt?.status || attempt?.state || "").toLowerCase()
        setOauthStatus(status || "pending")
        if (["complete", "completed", "connected", "success", "done"].includes(status)) {
          setOauthAttempt(null); app.toast("success", t("Sign-in completed")); await refreshAfterConnect(); setConnectTarget(null); setMethod(null)
        } else if (["failed", "expired", "error", "cancelled", "canceled"].includes(status)) {
          setOauthAttempt(null); setConnectError(attempt?.error?.message || attempt?.error || "Sign-in failed")
        }
      } catch { /* keep polling */ }
    }
    const timer = setInterval(poll, 2500)
    poll()
    return () => { cancelled = true; clearInterval(timer) }
  }, [oauthAttempt])

  const completeOAuth = async () => {
    if (!connId || !connectTarget || !oauthAttempt) return
    setConnectBusy(true); setConnectError(null)
    try {
      const targetID = oauthAttempt._integrationID || connectTarget.id
      await oc(connId, "POST", "/api/integration/" + encodeURIComponent(targetID) + "/connect/oauth/" + encodeURIComponent(oauthAttempt.attemptID) + "/complete", { body: { code: oauthCode.trim() || null } })
      setOauthStatus("complete")
      setOauthAttempt(null); app.toast("success", t("Sign-in completed")); await refreshAfterConnect(); setConnectTarget(null); setMethod(null)
    } catch (error: any) { setConnectError(error?.message || "Sign-in failed") } finally { setConnectBusy(false) }
  }

  const cancelOAuth = async () => {
    if (!connId || !connectTarget || !oauthAttempt) return
    try { await oc(connId, "DELETE", "/api/integration/" + encodeURIComponent(oauthAttempt._integrationID || connectTarget.id) + "/connect/oauth/" + encodeURIComponent(oauthAttempt.attemptID)) } catch { /* ignore */ }
    setOauthAttempt(null); setOauthStatus("")
  }

  const startCommand = async () => {
    if (!connId || !connectTarget || !method) return
    setConnectBusy(true); setConnectError(null)
    try {
      const response = await oc(connId, "POST", "/api/integration/" + encodeURIComponent(connectTarget.id) + "/connect/command", { body: { methodID: method.id, label: labelValue.trim() || null } })
      const attempt = response?.data
      if (attempt?.attemptID) { setCommandAttempt(attempt); setCommandStatus("pending") }
      else setConnectError("The server did not return a command attempt")
    } catch (error: any) { setConnectError(error?.message || t("Failed to connect provider")) } finally { setConnectBusy(false) }
  }

  useEffect(() => {
    if (!commandAttempt || !connId || !connectTarget) return
    let cancelled = false
    const poll = async () => {
      try {
        const response = await oc(connId, "GET", "/api/integration/" + encodeURIComponent(connectTarget.id) + "/connect/command/" + encodeURIComponent(commandAttempt.attemptID))
        if (cancelled) return
        const attempt = response?.data || response
        const status = String(attempt?.status?.type || attempt?.status || attempt?.state || "").toLowerCase()
        setCommandStatus(status || "pending")
        if (["complete", "completed", "connected", "success", "done"].includes(status)) {
          setCommandAttempt(null); app.toast("success", t("Sign-in completed")); await refreshAfterConnect(); setConnectTarget(null); setMethod(null)
        } else if (["failed", "expired", "error", "cancelled", "canceled"].includes(status)) {
          setCommandAttempt(null); setConnectError(attempt?.error?.message || attempt?.error || "Command failed")
        }
      } catch { /* keep polling */ }
    }
    const timer = setInterval(poll, 2500)
    poll()
    return () => { cancelled = true; clearInterval(timer) }
  }, [commandAttempt])

  const startExternal = async () => {
    if (!connId || !connectTarget || !method) return
    setConnectBusy(true); setConnectError(null)
    try {
      await oc(connId, "POST", "/api/integration/" + encodeURIComponent(connectTarget.id) + "/connect/external", { body: { methodID: method.id, label: labelValue.trim() || null, answer: (method.form || []).length ? connectForm : null } })
      app.toast("success", t("Saved"))
      await refreshAfterConnect(); setConnectTarget(null); setMethod(null)
    } catch (error: any) { setConnectError(error?.message || t("Failed to connect provider")) } finally { setConnectBusy(false) }
  }

  const removeCredential = async (credential: any) => {
    if (!connId) return
    try { await oc(connId, "DELETE", "/api/credential/" + encodeURIComponent(credential.id)); await refreshAfterConnect() } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const activateCredential = async (credential: any) => {
    if (!connId) return
    try { await oc(connId, "POST", "/api/credential/" + encodeURIComponent(credential.id) + "/activate", { body: {} }); await refreshAfterConnect() } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  const openConfig = async () => {
    setConfigOpen(true); setConfigBusy(true)
    try {
      const data = await studioJson("/studio/api/host/opencode-config")
      setConfigText(data.content || "{}"); setConfigPath(data.path || "")
    } catch (error: any) { app.toast("error", error?.message || "Failed"); setConfigOpen(false) } finally { setConfigBusy(false) }
  }
  const saveConfig = async () => {
    setConfigBusy(true)
    try {
      await studioJson("/studio/api/host/opencode-config", { method: "PUT", body: { content: configText } })
      app.toast("success", t("Config saved. OpenCode reloads it automatically."))
      setConfigOpen(false)
      await chat.loadCatalogs().catch(() => {}); load()
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setConfigBusy(false) }
  }

  const methods = connectTarget ? connectMethodsForIntegration(connectTarget, integrations) : []
  const oauthUrl = oauthAttempt?.url

  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Models & providers")}</h1><p className="muted">{t("Providers")} · {t("Connected accounts")} · {t("Models")}</p></div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => chat.loadCatalogs().catch(() => {})}><RefreshCw size={14} />{t("Refresh")}</Button>
          {isLocal ? <Button variant="primary" onClick={openConfig}><FileJson size={14} />{t("Edit config")}</Button> : null}
        </div>
      </div>

      {defaultInfo ? (
        <div className="card settings-card default-model-card">
          <div className="default-model-icon"><Star size={18} /></div>
          <div className="grow"><div className="small muted">{t("Default model")}</div><div className="default-model-name">{defaultInfo.name || defaultInfo.id} <span className="muted small">{defaultInfo.providerID}/{defaultInfo.modelID || defaultInfo.id}</span></div></div>
          <Badge>{formatNumber(defaultInfo.limit?.context || 0)} {t("ctx")}</Badge>
        </div>
      ) : null}

      <section className="section">
        <div className="section-title"><Boxes size={16} />{t("Providers")}<span className="muted small">{connectedIDs.size + [...configuredIDs].filter((id: any) => !connectedIDs.has(id)).length} {t("Connected")}</span></div>
        <div className="toolbar-row">
          <div className="input-with-icon grow"><Search size={15} /><input type="search" inputMode="search" enterKeyHint="search" autoCapitalize="off" spellCheck={false} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && query) { event.preventDefault(); setQuery("") } }} placeholder={t("Search")} aria-label={t("Search")} />{query ? <button type="button" className="search-clear" aria-label={t("Clear search")} onClick={() => setQuery("")}><X size={14} /></button> : null}</div>
        </div>
        {loading && integrations.length === 0 ? <div className="loading-chat"><Loader2 className="spin" /></div> : null}
        <div className="integration-grid">
          {(query.trim() || showAllProviders ? filteredIntegrations : filteredIntegrations.slice(0, 12)).map((integration) => {
            const connected = connectedIDs.has(integration.id)
            const configured = !connected && configuredIDs.has(integration.id)
            return (
              <button key={integration.id} type="button" className={cn("integration-card", (connected || configured) && "is-connected")} onClick={() => openConnect(integration)}>
                <div className="integration-head">
                  <span className="integration-name">{integration.name || integration.id}</span>
                  {connected ? <Badge tone="good"><Check size={11} />{t("Connected")}</Badge> : configured ? <Badge tone="good"><Check size={11} />{t("Configured")}</Badge> : null}
                </div>
                <div className="integration-id">{integration.id}</div>
                <div className="integration-methods">
                  {(integration.methods || []).slice(0, 3).map((item: any, index: number) => <span key={index} className="method-chip">{methodLabel(item, t)}</span>)}
                </div>
              </button>
            )
          })}
        </div>
        {!loading && filteredIntegrations.length === 0 ? <div className="muted small pad">{query ? t("No results") : t("No providers yet")}</div> : null}
        {!loading && !query.trim() && filteredIntegrations.length > 12 ? (
          <button type="button" className="show-more-btn" onClick={() => setShowAllProviders((value) => !value)}>
            {showAllProviders ? t("Show less") : t("Show all providers") + " (" + filteredIntegrations.length + ")"}
          </button>
        ) : null}
        {!isLocal ? <p className="muted small">Custom providers via opencode.json are edited on the host machine ({t("Local engine")}).</p> : null}
      </section>

      <section className="section">
        <div className="section-title"><ShieldCheck size={16} />{t("Connected credentials")}</div>
        {credentials.length === 0 ? <div className="muted small">{t("No saved credentials")}</div> : (
          <div className="credential-list">
            {credentials.map((credential) => (
              <div key={credential.id} className="credential-row">
                <div className="grow">
                  <div>{credential.label || credential.integrationID} {credential.active ? <Badge tone="good">{t("Active")}</Badge> : null}</div>
                  <div className="muted small">{credential.integrationID} · {credential.value?.type || "credential"}{credential.value?.type === "key" ? " · ••••" : ""}</div>
                </div>
                {!credential.active ? <Button size="sm" variant="ghost" onClick={() => activateCredential(credential)}>{t("Use")}</Button> : null}
                <IconButton label={t("Remove credential")} onClick={() => setPendingCredential(credential)}><Trash2 size={15} /></IconButton>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="section">
        <div className="section-title"><Boxes size={16} />{t("Models")}<span className="muted small">{chat.models.length}</span></div>
        <div className="toolbar-row">
          <div className="input-with-icon grow"><Search size={15} /><input type="search" inputMode="search" enterKeyHint="search" autoCapitalize="off" spellCheck={false} value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && modelSearch) { event.preventDefault(); setModelSearch("") } }} placeholder={t("Search models")} aria-label={t("Search models")} />{modelSearch ? <button type="button" className="search-clear" aria-label={t("Clear search")} onClick={() => setModelSearch("")}><X size={14} /></button> : null}</div>
          <label className="check-line small"><input type="checkbox" checked={showAllModels} onChange={(event) => setShowAllModels(event.target.checked)} />{t("Show hidden")}</label>
        </div>
        {chat.models.length === 0 ? <EmptyState title={t("No models available")} body={t("Connect a provider to choose a model.")}><Button variant="primary" onClick={() => setQuery("")}>{t("Providers")}</Button></EmptyState> : null}
        <div className="model-grid">
          {filteredModels.map((model) => (
            <div key={model.providerID + "/" + (model.modelID || model.id)} className={cn("model-card", model.enabled === false && "is-disabled")}>
              <div className="model-card-head">
                <span className="model-card-name">{model.name || model.id}</span>
                {model.enabled === false ? <Badge>{t("Disabled")}</Badge> : null}
              </div>
              <div className="muted small mono">{model.providerID}/{model.id}</div>
              <div className="model-card-badges">
                {model.limit?.context ? <Badge>{formatNumber(model.limit.context)} {t("Context")}</Badge> : null}
                {model.limit?.output ? <Badge>{formatNumber(model.limit.output)} {t("Max output")}</Badge> : null}
                {model.capabilities?.tools ? <Badge>{t("Tools")}</Badge> : null}
                {model.capabilities?.input?.includes("image") ? <Badge>{t("Vision")}</Badge> : null}
                {(model.variants || []).length ? <Badge>{(model.variants || []).map((variant: any) => variant.id).join(" / ")}</Badge> : null}
              </div>
            </div>
          ))}
        </div>
        {chat.models.length > 0 && filteredModels.length === 0 ? <div className="muted small pad">{t("No results")}</div> : null}
      </section>

      <Modal open={Boolean(connectTarget)} onClose={closeConnect} title={(connectTarget?.name || "") + " · " + t("Connect provider")} wide>
        {connectTarget ? (
          <div className="connect-modal">
            {methods.length > 1 ? (
              <div className="provider-chips">
                {methods.map((item: any, index: number) => (
                  <button key={index} type="button" className={cn("chip", method === item && "is-active")} onClick={() => { setMethod(item); setConnectError(null); setOauthAttempt(null); setCommandAttempt(null) }}>{methodLabel(item, t)}</button>
                ))}
              </div>
            ) : null}
            {method ? (
              <>
                {method.type === "key" ? (
                  <>
                    {(method.form || []).length ? <MethodForm fields={method.form} value={connectForm} onChange={setConnectForm} /> : (
                      <Field label={t("API key")}><input type="password" value={keyValue} onChange={(event) => setKeyValue(event.target.value)} placeholder="sk-..." autoComplete="off" autoFocus /></Field>
                    )}
                    <Field label={t("Label")}><input value={labelValue} onChange={(event) => setLabelValue(event.target.value)} placeholder="Work" /></Field>
                    <div className="modal-actions-row">
                      <Button variant="primary" busy={connectBusy} onClick={submitKey}><KeyRound size={14} />{t("Connect")}</Button>
                      <Button variant="ghost" onClick={closeConnect}>{t("Cancel")}</Button>
                    </div>
                  </>
                ) : null}
                {method.type === "env" ? (
                  <>
                    <p className="muted">{t("Set one of these variables on the host and restart OpenCode:")}</p>
                    <div className="pairing-links">{(method.names || []).map((name: string) => <code key={name}>{name}</code>)}</div>
                    <div className="modal-actions-row"><Button variant="ghost" onClick={closeConnect}>{t("Close")}</Button></div>
                  </>
                ) : null}
                {method.type === "oauth" ? (
                  <>
                    {method.integrationID === "opencode" ? <p className="muted small">{t("Signs in with your OpenCode Console account and enables OpenCode Go models.")}</p> : null}
                    {!oauthAttempt ? (
                      <>
                        <Field label={t("Label")}><input value={labelValue} onChange={(event) => setLabelValue(event.target.value)} placeholder="Personal" /></Field>
                        {(method.form || []).length ? <MethodForm fields={method.form} value={connectForm} onChange={setConnectForm} /> : null}
                        <div className="modal-actions-row"><Button variant="primary" busy={connectBusy} onClick={startOAuth}><ExternalLink size={14} />{t("Sign in with browser")}</Button><Button variant="ghost" onClick={closeConnect}>{t("Cancel")}</Button></div>
                      </>
                    ) : (
                      <div className="oauth-step">
                        {oauthAttempt.notice ? <div className="warn-banner">{oauthAttempt.notice}</div> : null}
                        <p className="muted">{oauthAttempt.instructions || t("Open the link, complete sign-in, then confirm here.")}</p>
                        {oauthUrl ? <Button variant="default" onClick={() => openExternalUrl(oauthUrl)}><ExternalLink size={14} />{t("Open sign-in page")}</Button> : null}
                        {oauthAttempt.url ? <div className="oauth-url"><code>{oauthAttempt.url}</code><CopyButton text={oauthAttempt.url} small /></div> : null}
                        {oauthAttempt.paste !== false ? <Field label={t("Paste authorization code")}><input value={oauthCode} onChange={(event) => setOauthCode(event.target.value)} /></Field> : null}
                        <div className="muted small"><Loader2 size={12} className="spin" /> {t("Waiting for sign-in…")} {oauthStatus}</div>
                        <div className="modal-actions-row">
                          <Button variant="primary" busy={connectBusy} onClick={completeOAuth}>{t("I finished sign-in")}</Button>
                          <Button variant="ghost" onClick={cancelOAuth}>{t("Cancel")}</Button>
                        </div>
                      </div>
                    )}
                  </>
                ) : null}
                {method.type === "external" ? (
                  <>
                    {(method.form || []).length ? <MethodForm fields={method.form} value={connectForm} onChange={setConnectForm} /> : null}
                    <p className="muted small">{t("This method runs a command on the host.")}</p>
                    <div className="modal-actions-row"><Button variant="primary" busy={connectBusy} onClick={startExternal}>{t("Connect")}</Button><Button variant="ghost" onClick={closeConnect}>{t("Cancel")}</Button></div>
                  </>
                ) : null}
                {method.type === "command" ? (
                  <>
                    {!commandAttempt ? (
                      <>
                        <p className="muted">{t("This method runs a command on the host.")}</p>
                        <Field label={t("Label")}><input value={labelValue} onChange={(event) => setLabelValue(event.target.value)} /></Field>
                        <div className="modal-actions-row"><Button variant="primary" busy={connectBusy} onClick={startCommand}>{t("Start login")}</Button><Button variant="ghost" onClick={closeConnect}>{t("Cancel")}</Button></div>
                      </>
                    ) : (
                      <div className="oauth-step">
                        <pre className="tool-pre">{JSON.stringify(commandAttempt, null, 2)}</pre>
                        <div className="muted small"><Loader2 size={12} className="spin" /> {t("Waiting for command login…")} {commandStatus}</div>
                        <Button variant="ghost" onClick={() => { setCommandAttempt(null); setCommandStatus("") }}>{t("Back")}</Button>
                      </div>
                    )}
                  </>
                ) : null}
                {connectError ? <div className="error-banner" role="alert">{connectError}</div> : null}
              </>
            ) : <div className="muted small">{t("No methods")}</div>}
          </div>
        ) : null}
      </Modal>

      <Modal open={configOpen} onClose={() => setConfigOpen(false)} title={t("OpenCode config")} wide footer={<><Button variant="ghost" onClick={() => setConfigOpen(false)}>{t("Cancel")}</Button><Button variant="primary" busy={configBusy} onClick={saveConfig}><Save size={14} />{t("Save")}</Button></>}>
        <p className="muted small">{t("Providers are configured in opencode.json. Edit the config below to add custom providers, models, agents or MCP servers.")}</p>
        <div className="muted small mono">{configPath}</div>
        <textarea className="config-editor" value={configText} onChange={(event) => setConfigText(event.target.value)} spellCheck={false} rows={20} />
      </Modal>
      <ConfirmDialog
        open={Boolean(pendingCredential)}
        title={t("Remove credential")}
        body={pendingCredential ? (pendingCredential.label || pendingCredential.integrationID) : ""}
        confirmLabel={t("Remove")}
        danger
        onCancel={() => setPendingCredential(null)}
        onConfirm={async () => { const credential = pendingCredential; setPendingCredential(null); if (credential) await removeCredential(credential) }}
      />
    </div>
  )
}
