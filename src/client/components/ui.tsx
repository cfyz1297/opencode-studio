import React, { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Check, Copy, Loader2, X } from "lucide-react"
import { cn, copyText } from "../util"
import { useT } from "../appStore"

export function Spinner({ size = 16, className = "" }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={cn("spin", className)} aria-hidden="true" />
}

export function Button({ children, variant = "default", size = "md", className = "", busy = false, disabled = false, type = "button", ...props }: any) {
  return (
    <button type={type} className={cn("btn", "btn-" + variant, "btn-" + size, className)} disabled={disabled || busy} aria-busy={busy || undefined} {...props}>
      {busy ? <Spinner size={size === "sm" ? 13 : 15} /> : null}
      {children}
    </button>
  )
}

export function IconButton({ label, children, className = "", active = false, busy = false, disabled = false, type = "button", ...props }: any) {
  return (
    <button type={type} className={cn("icon-btn", active && "is-active", className)} aria-label={label} title={label} disabled={disabled || busy} aria-busy={busy || undefined} {...props}>
      {busy ? <Spinner size={15} /> : children}
    </button>
  )
}

export function Badge({ children, tone = "default", className = "" }: any) {
  return <span className={cn("badge", "badge-" + tone, className)}>{children}</span>
}

export function Switch({ checked, onChange, label, disabled = false }: any) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className={cn("switch", checked && "is-on")} onClick={() => onChange(!checked)}>
      <span className="switch-thumb" />
    </button>
  )
}

const modalStack: object[] = []

export function Modal({ open, onClose, title, children, footer, wide = false, className = "" }: any) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  const dragRef = useRef<{ startX: number; startY: number; lastDy: number; active: boolean } | null>(null)
  const closeTimer = useRef<any>(null)
  onCloseRef.current = onClose
  useEffect(() => {
    if (!open) return
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
    const entry = {}
    modalStack.push(entry)
    const root = ref.current
    if (root) { root.classList.remove("is-dragging", "is-closing"); root.style.transform = "" }
    const previous = document.activeElement as HTMLElement | null
    const onKey = (event: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== entry) return
      if (event.key === "Escape") { event.stopPropagation(); onCloseRef.current?.(); return }
      if (event.key !== "Tab" || !root) return
      const focusable = Array.from(root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter((element) => element.getClientRects().length > 0)
      if (focusable.length === 0) { event.preventDefault(); return }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (event.shiftKey && (active === first || !root.contains(active))) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (active === last || !root.contains(active))) { event.preventDefault(); first.focus() }
    }
    document.addEventListener("keydown", onKey)
    const timer = setTimeout(() => {
      const root = ref.current
      if (!root) return
      const target = root.querySelector("[autofocus]") || root.querySelector("input:not([type='hidden']), textarea, select") || root.querySelector("button")
      ;(target as HTMLElement | null)?.focus?.()
    }, 30)
    return () => {
      const index = modalStack.indexOf(entry)
      if (index >= 0) modalStack.splice(index, 1)
      document.removeEventListener("keydown", onKey)
      clearTimeout(timer)
      if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
      previous?.focus?.()
    }
  }, [open])
  const onSheetTouchStart = (event: React.TouchEvent) => {
    const root = ref.current
    if (!root || !window.matchMedia?.("(max-width: 720px)").matches || event.touches.length !== 1) return
    const target = event.target as Element
    if (target.closest("input, textarea, select, button, a, [contenteditable='true']")) return
    const body = root.querySelector(".modal-body") as HTMLElement | null
    if (body && target.closest(".modal-body") && body.scrollTop > 0) return
    const touch = event.touches[0]
    dragRef.current = { startX: touch.clientX, startY: touch.clientY, lastDy: 0, active: false }
  }
  const onSheetTouchMove = (event: React.TouchEvent) => {
    const drag = dragRef.current
    const root = ref.current
    if (!drag || !root || event.touches.length === 0) return
    const touch = event.touches[0]
    const dx = touch.clientX - drag.startX
    const dy = touch.clientY - drag.startY
    if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) return
    if (dy > 4) {
      drag.active = true
      drag.lastDy = dy
      root.classList.add("is-dragging")
      root.style.transform = "translate3d(0," + dy + "px,0)"
    }
  }
  const finishSheetDrag = (allowClose: boolean) => {
    const drag = dragRef.current
    const root = ref.current
    dragRef.current = null
    if (!drag || !root) return
    root.classList.remove("is-dragging")
    if (allowClose && drag.active && drag.lastDy > 80) {
      root.classList.add("is-closing")
      root.style.transform = "translate3d(0,100%,0)"
      closeTimer.current = setTimeout(() => { closeTimer.current = null; onCloseRef.current?.() }, 180)
    } else {
      root.style.transform = ""
    }
  }
  if (!open) return null
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose?.() }}>
      <div
        className={cn("modal", wide && "modal-wide", className)}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        ref={ref}
        onTouchStart={onSheetTouchStart}
        onTouchMove={onSheetTouchMove}
        onTouchEnd={() => finishSheetDrag(true)}
        onTouchCancel={() => finishSheetDrag(false)}
      >
        <div className="modal-header">
          <h2 className="modal-title">{title}</h2>
          <IconButton label={t("Close")} onClick={onClose}><X size={18} /></IconButton>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  )
}

export function ConfirmDialog({ open, title, body, confirmLabel, danger = false, onConfirm, onCancel, busy = false }: any) {
  const t = useT()
  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onCancel}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>{t("Cancel")}</Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm} busy={busy}>{confirmLabel || t("Confirm")}</Button>
        </>
      }
    >
      <p className="muted">{body}</p>
    </Modal>
  )
}

export function CopyButton({ text, label, className = "", small = false }: { text: string; label?: string; className?: string; small?: boolean }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      if (await copyText(text)) {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }
    } catch { /* ignore */ }
  }
  return (
    <button type="button" className={cn("copy-btn", small && "copy-btn-sm", className)} onClick={copy} title={t("Copy")} aria-label={label || t("Copy")}>
      {copied ? <Check size={small ? 12 : 14} /> : <Copy size={small ? 12 : 14} />}
      {label ? <span>{copied ? t("Copied") : label}</span> : null}
    </button>
  )
}

export function Tabs({ tabs, value, onChange, className = "" }: any) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    let nextIndex = index
    if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length
    else if (event.key === "Home") nextIndex = 0
    else nextIndex = tabs.length - 1
    const next = tabs[nextIndex]
    if (!next) return
    onChange(next.id)
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    buttons?.[nextIndex]?.focus()
  }
  return (
    <div className={cn("tabs", className)} role="tablist">
      {tabs.map((tab: any, index: number) => (
        <button key={tab.id} type="button" role="tab" aria-selected={value === tab.id} tabIndex={value === tab.id ? 0 : -1} onKeyDown={(event) => onKeyDown(event, index)} className={cn("tab", value === tab.id && "is-active")} onClick={() => onChange(tab.id)}>
          {tab.icon}
          {tab.label}
          {tab.count !== undefined && tab.count > 0 ? <span className="tab-count">{tab.count}</span> : null}
        </button>
      ))}
    </div>
  )
}

export function Field({ label, hint, children, className = "" }: any) {
  return (
    <label className={cn("field", className)}>
      {label ? <span className="field-label">{label}</span> : null}
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  )
}

export function EmptyState({ icon, title, body, children }: any) {
  return (
    <div className="empty-state">
      {icon ? <div className="empty-icon">{icon}</div> : null}
      {title ? <h3>{title}</h3> : null}
      {body ? <p className="muted">{body}</p> : null}
      {children ? <div className="empty-actions">{children}</div> : null}
    </div>
  )
}

export function ErrorBanner({ error, onRetry }: any) {
  const t = useT()
  if (!error) return null
  return (
    <div className="error-banner" role="alert">
      <span>{typeof error === "string" ? error : error.message || t("Something went wrong")}</span>
      {onRetry ? <Button size="sm" variant="ghost" onClick={onRetry}>{t("Retry")}</Button> : null}
    </div>
  )
}

export function JsonView({ value, className = "" }: any) {
  let text = ""
  try { text = typeof value === "string" ? value : JSON.stringify(value, null, 2) } catch { text = String(value) }
  return (
    <div className={cn("json-view", className)}>
      <CopyButton text={text} small className="json-copy" />
      <pre>{text}</pre>
    </div>
  )
}
