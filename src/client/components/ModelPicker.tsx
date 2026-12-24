import React, { useEffect, useMemo, useState } from "react"
import { Check, Eye, EyeOff, Search, Star, X } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { cn, formatNumber } from "../util"
import { Badge, Button, IconButton, Modal } from "./ui"

export default function ModelPicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const chat = useChat()
  const app = useApp()
  const [search, setSearch] = useState("")
  const [provider, setProvider] = useState<string>("all")
  const [showHidden, setShowHidden] = useState(false)
  const [pending, setPending] = useState<any | null>(null)
  useEffect(() => { if (open) { setSearch(""); setPending(null) } }, [open])

  const modelKey = (model: any) => model.providerID + "/" + (model.modelID || model.id)
  const currentKey = chat.modelRef ? chat.modelRef.providerID + "/" + chat.modelRef.id : ""
  const modelRefOf = (model: any) => ({ providerID: model.providerID, id: model.modelID || model.id })
  const isHidden = (model: any) => app.prefs.hiddenModels.includes(modelKey(model))
  const isFavorite = (model: any) => app.prefs.favorites.includes(modelKey(model))

  const providers = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of chat.providers) map.set(item.id, item.name || item.id)
    for (const model of chat.models) if (!map.has(model.providerID)) map.set(model.providerID, model.providerID)
    return [...map.entries()].map(([id, name]) => ({ id, name }))
  }, [chat.providers, chat.models])

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase()
    return chat.models
      .filter((model) => model.enabled !== false && (!model.type || model.type === "chat"))
      .filter((model) => showHidden || !isHidden(model))
      .filter((model) => provider === "all" || model.providerID === provider)
      .filter((model) => !query || (model.name || "").toLowerCase().includes(query) || modelKey(model).toLowerCase().includes(query) || (providers.find((p) => p.id === model.providerID)?.name || "").toLowerCase().includes(query))
      .sort((a, b) => {
        const favA = isFavorite(a) ? 0 : 1, favB = isFavorite(b) ? 0 : 1
        if (favA !== favB) return favA - favB
        return (a.name || a.id).localeCompare(b.name || b.id)
      })
  }, [chat.models, search, provider, showHidden, app.prefs.hiddenModels, app.prefs.favorites, providers])

  const grouped = useMemo(() => {
    const map = new Map<string, any[]>()
    for (const model of filtered) {
      if (!map.has(model.providerID)) map.set(model.providerID, [])
      map.get(model.providerID)!.push(model)
    }
    return [...map.entries()]
  }, [filtered])

  const pendingModel = pending
  const pendingVariants = pendingModel?.variants || []
  const pendingKey = pendingModel ? modelKey(pendingModel) : ""
  const currentVariant = pendingKey === currentKey ? (chat.modelRef?.variant || "default") : null
  const close = () => { setSearch(""); setPending(null); onClose() }

  const applyModel = (model: any, variant?: string) => {
    const ref: any = modelRefOf(model)
    if (variant && variant !== "default") ref.variant = variant
    chat.setModelRef(ref)
    close()
  }

  const clickModel = (model: any) => {
    const variants = (model.variants || []).filter((variant: any) => variant && variant.id)
    if (variants.length > 0) {
      setPending(model)
      return
    }
    applyModel(model)
  }

  const toggleFavorite = (model: any) => {
    const key = modelKey(model)
    const favorites = app.prefs.favorites.includes(key) ? app.prefs.favorites.filter((item) => item !== key) : [...app.prefs.favorites, key]
    app.setPrefs({ favorites })
  }
  const toggleHidden = (model: any) => {
    const key = modelKey(model)
    const hiddenModels = app.prefs.hiddenModels.includes(key) ? app.prefs.hiddenModels.filter((item) => item !== key) : [...app.prefs.hiddenModels, key]
    app.setPrefs({ hiddenModels })
  }

  return (
    <Modal open={open} onClose={close} title={t("Choose model")} wide>
      <div className="model-picker">
        <div className="model-picker-toolbar">
          <div className="input-with-icon grow">
            <Search size={15} />
            <input type="search" inputMode="search" enterKeyHint="search" autoCapitalize="off" spellCheck={false} autoFocus value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && search) { event.preventDefault(); event.stopPropagation(); setSearch("") } }} placeholder={t("Search models")} aria-label={t("Search models")} />
            {search ? <button type="button" className="search-clear" aria-label={t("Clear search")} onClick={() => setSearch("")}><X size={14} /></button> : null}
          </div>
          <IconButton label={t("Show hidden models")} active={showHidden} onClick={() => setShowHidden(!showHidden)}>{showHidden ? <Eye size={16} /> : <EyeOff size={16} />}</IconButton>
        </div>
        <div className="provider-chips">
          <button type="button" className={cn("chip", provider === "all" && "is-active")} onClick={() => setProvider("all")}>{t("All")}</button>
          {providers.map((item) => (
            <button key={item.id} type="button" className={cn("chip", provider === item.id && "is-active")} onClick={() => setProvider(item.id)}>{item.name}</button>
          ))}
        </div>
        {pendingModel ? (
          <div className="variant-picker">
            <div className="variant-title">{pendingModel.name || pendingModel.id} · {t("Thinking effort")}</div>
            <div className="variant-chips">
              <button type="button" className={cn("chip", currentVariant === "default" && "is-active")} onClick={() => applyModel(pendingModel)}>{t("Default")}</button>
              {pendingVariants.map((variant: any) => (
                <button key={variant.id} type="button" className={cn("chip", currentVariant === variant.id && "is-active")} onClick={() => applyModel(pendingModel, variant.id)}>{variant.id}</button>
              ))}
            </div>
            <Button variant="ghost" size="sm" onClick={() => setPending(null)}>{t("Back")}</Button>
          </div>
        ) : null}
        <div className="model-list">
          {grouped.length === 0 ? <div className="muted pad">{chat.models.length === 0 ? t("No models available") + ". " + t("Connect a provider to choose a model.") : t("No results")}</div> : null}
          {grouped.map(([providerID, list]) => (
            <div key={providerID} className="model-group">
              <div className="model-group-title">{providers.find((item) => item.id === providerID)?.name || providerID}</div>
              {list.map((model) => {
                const key = modelKey(model)
                const selected = currentKey === key
                const variants = (model.variants || []).filter((variant: any) => variant && variant.id)
                return (
                  <div key={key} className={cn("model-row", selected && "is-selected")}>
                    <button type="button" className="model-row-main" onClick={() => clickModel(model)}>
                      <span className="model-row-name">{model.name || model.id}</span>
                      <span className="model-row-id">{model.id}</span>
                      <span className="model-row-badges">
                        {selected ? <Check size={14} className="text-good" /> : null}
                        {model.limit?.context ? <Badge>{formatNumber(model.limit.context)} {t("ctx")}</Badge> : null}
                        {model.capabilities?.tools ? <Badge>{t("Tools")}</Badge> : null}
                        {model.capabilities?.input?.includes("image") ? <Badge>{t("Vision")}</Badge> : null}
                        {variants.length ? <Badge>{variants.map((variant: any) => variant.id).join(" / ")}</Badge> : null}
                      </span>
                    </button>
                    <div className="model-row-actions">
                      <IconButton label={t("Favorites")} onClick={() => toggleFavorite(model)} className={cn(isFavorite(model) && "is-favorited")}><Star size={15} fill={isFavorite(model) ? "currentColor" : "none"} /></IconButton>
                      <IconButton label={isHidden(model) ? t("Show model") : t("Hide model")} onClick={() => toggleHidden(model)}>{isHidden(model) ? <Eye size={15} /> : <EyeOff size={15} />}</IconButton>
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
        <div className="model-picker-footer">
          <Button variant="ghost" size="sm" onClick={() => { onClose(); window.location.hash = "#/models" }}>{t("Models & providers")}</Button>
        </div>
      </div>
    </Modal>
  )
}
