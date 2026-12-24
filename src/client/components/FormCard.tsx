import React, { useRef, useState } from "react"
import { MessageCircleQuestion } from "lucide-react"
import { initialFormAnswer, isFieldVisible, safeExternalUrl, validateFormAnswer, withCustomMultiselect } from "../../shared/forms.mjs"
import { Button } from "./ui"
import { useApp, useT } from "../appStore"
import { translateFormText } from "../../shared/form-text.mjs"

const ERROR_TEXT: Record<string, string> = {
  required: "Field is required", format: "Invalid format", pattern: "Invalid format",
  minLength: "Too short", maxLength: "Too long", minimum: "Value is too small", maximum: "Value is too large",
  type: "Invalid value", minItems: "Select more items", maxItems: "Select fewer items",
}

export default function FormCard({ form, onSubmit, onCancel }: { form: any; onSubmit: (answer: Record<string, any>) => Promise<void>; onCancel?: () => Promise<void> }) {
  const t = useT()
  const app = useApp()
  const language = app.prefs.language
  const fields: any[] = form.fields || []
  const [answer, setAnswer] = useState<Record<string, any>>(() => initialFormAnswer(fields))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [customValues, setCustomValues] = useState<Record<string, string>>({})
  const cardRef = useRef<HTMLDivElement>(null)
  const errorText = (code: string) => t(ERROR_TEXT[code] || code)
  const submitOnEnter = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }
  const localize = (value: unknown, fallback = "") => translateFormText(language, typeof value === "string" ? value : fallback, t)
  const formTitle = localize(form.title) || t("Questions")
  const fieldTitle = (field: any) => localize(field.title) || localize(field.key)
  const setValue = (key: string, value: any) => {
    setAnswer((previous) => ({ ...previous, [key]: value }))
    setErrors((previous) => { const next = { ...previous }; delete next[key]; return next })
  }

  const submit = async () => {
    const result = validateFormAnswer(fields, answer)
    if (!result.ok) {
      setErrors(result.errors)
      requestAnimationFrame(() => {
        const card = cardRef.current
        card?.querySelector(".form-error")?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
        ;(card?.querySelector('[aria-invalid="true"]') as HTMLElement | null)?.focus?.()
      })
      return
    }
    const payload: Record<string, any> = {}
    for (const field of fields) {
      if (!isFieldVisible(field, fields, answer)) continue
      const value = answer[field.key]
      if (value !== undefined) payload[field.key] = value
    }
    setBusy(true)
    try { await onSubmit(payload) } catch (error: any) { app.toast("error", error?.message || t("Failed")) } finally { setBusy(false) }
  }

  return (
    <div className="form-card" ref={cardRef} role="dialog" aria-label={formTitle}>
      <div className="form-head">
        <MessageCircleQuestion size={18} />
        <div className="form-title">{formTitle}</div>
      </div>
      <div className="form-fields">
        {fields.map((field) => {
          if (field.type === "external") {
            const externalUrl = safeExternalUrl(field.url)
            return (
              <div key={field.key} className="form-field">
                <div className="form-field-title">{fieldTitle(field)}</div>
                {field.description ? <div className="form-field-desc">{localize(field.description)}</div> : null}
                {externalUrl ? <a className="btn btn-default btn-sm" href={externalUrl} target="_blank" rel="noopener noreferrer">{t("Open")}</a> : null}
              </div>
            )
          }
          const visible = isFieldVisible(field, fields, answer)
          if (!visible) return null
          if (field.type === "boolean") {
            return (
              <label key={field.key} className="form-field form-check">
                <input type="checkbox" checked={Boolean(answer[field.key])} onChange={(event) => setValue(field.key, event.target.checked)} />
                <span><span className="form-field-title">{fieldTitle(field)}</span>{field.description ? <span className="form-field-desc">{localize(field.description)}</span> : null}</span>
              </label>
            )
          }
          if (field.type === "multiselect") {
            const selected: string[] = Array.isArray(answer[field.key]) ? answer[field.key] : []
            return (
              <div key={field.key} className="form-field">
                <div className="form-field-title">{fieldTitle(field)}{field.required ? <span className="required">*</span> : null}</div>
                {field.description ? <div className="form-field-desc">{localize(field.description)}</div> : null}
                <div className="form-options">
                  {(field.options || []).map((option: any) => (
                    <label key={option.value} className={"form-option" + (selected.includes(option.value) ? " is-selected" : "")}>
                      <input type="checkbox" checked={selected.includes(option.value)} onChange={(event) => {
                        const next = event.target.checked ? [...selected, option.value] : selected.filter((item) => item !== option.value)
                        setValue(field.key, next)
                      }} />
                      <span><span className="form-option-label">{localize(option.label)}</span>{option.description ? <span className="form-option-desc">{localize(option.description)}</span> : null}</span>
                    </label>
                  ))}
                  {field.custom ? (
                    <div className="form-option-custom">
                      <input value={customValues[field.key] || ""} placeholder={t("Other answer")} aria-invalid={errors[field.key] ? true : undefined} onKeyDown={submitOnEnter} onChange={(event) => {
                        const raw = event.target.value
                        setCustomValues((previous) => ({ ...previous, [field.key]: raw }))
                        setValue(field.key, withCustomMultiselect(field.options, selected, raw))
                      }} />
                    </div>
                  ) : null}
                </div>
                {errors[field.key] ? <div className="form-error" role="alert">{errorText(errors[field.key])}</div> : null}
              </div>
            )
          }
          if (field.type === "number" || field.type === "integer") {
            return (
              <div key={field.key} className="form-field">
                <div className="form-field-title">{fieldTitle(field)}{field.required ? <span className="required">*</span> : null}</div>
                {field.description ? <div className="form-field-desc">{localize(field.description)}</div> : null}
                <input type="number" step={field.type === "integer" ? 1 : "any"} min={field.minimum} max={field.maximum} value={answer[field.key] ?? ""} aria-invalid={errors[field.key] ? true : undefined} onKeyDown={submitOnEnter} onChange={(event) => setValue(field.key, event.target.value === "" ? undefined : Number(event.target.value))} />
                {errors[field.key] ? <div className="form-error" role="alert">{errorText(errors[field.key])}</div> : null}
              </div>
            )
          }
          // string field, optionally with options and a custom answer
          if (Array.isArray(field.options) && field.options.length > 0 && field.custom !== true) {
            return (
              <div key={field.key} className="form-field">
                <div className="form-field-title">{fieldTitle(field)}{field.required ? <span className="required">*</span> : null}</div>
                {field.description ? <div className="form-field-desc">{localize(field.description)}</div> : null}
                <div className="form-options">
                  {field.options.map((option: any) => (
                    <label key={option.value} className={"form-option" + (answer[field.key] === option.value ? " is-selected" : "")}>
                      <input type="radio" name={field.key} checked={answer[field.key] === option.value} onChange={() => setValue(field.key, option.value)} />
                      <span><span className="form-option-label">{localize(option.label)}</span>{option.description ? <span className="form-option-desc">{localize(option.description)}</span> : null}</span>
                    </label>
                  ))}
                </div>
                {errors[field.key] ? <div className="form-error" role="alert">{errorText(errors[field.key])}</div> : null}
              </div>
            )
          }
          return (
            <div key={field.key} className="form-field">
              <div className="form-field-title">{fieldTitle(field)}{field.required ? <span className="required">*</span> : null}</div>
              {field.description ? <div className="form-field-desc">{localize(field.description)}</div> : null}
              {Array.isArray(field.options) && field.options.length > 0 ? (
                <div className="form-options">
                  {field.options.map((option: any) => (
                    <label key={option.value} className={"form-option" + (answer[field.key] === option.value ? " is-selected" : "")}>
                      <input type="radio" name={field.key} checked={answer[field.key] === option.value} onChange={() => { setCustomValues((p) => ({ ...p, [field.key]: "" })); setValue(field.key, option.value) }} />
                      <span><span className="form-option-label">{localize(option.label)}</span>{option.description ? <span className="form-option-desc">{localize(option.description)}</span> : null}</span>
                    </label>
                  ))}
                  {field.custom ? (
                    <div className="form-option-custom">
                      <input value={customValues[field.key] || ""} placeholder={t("Type your own answer")} aria-invalid={errors[field.key] ? true : undefined} onKeyDown={submitOnEnter} onChange={(event) => { setCustomValues((p) => ({ ...p, [field.key]: event.target.value })); setValue(field.key, event.target.value) }} />
                    </div>
                  ) : null}
                </div>
              ) : (
                <input value={answer[field.key] ?? ""} placeholder={localize(field.placeholder) || t("Type an answer")} maxLength={field.maxLength} minLength={field.minLength} aria-invalid={errors[field.key] ? true : undefined} onKeyDown={submitOnEnter} onChange={(event) => setValue(field.key, event.target.value)} />
              )}
              {errors[field.key] ? <div className="form-error" role="alert">{errorText(errors[field.key])}</div> : null}
            </div>
          )
        })}
      </div>
      <div className="form-actions">
        <Button variant="primary" onClick={submit} busy={busy}>{t("Submit")}</Button>
        {onCancel ? <Button variant="ghost" onClick={() => onCancel()} disabled={busy}>{t("Cancel question")}</Button> : null}
      </div>
    </div>
  )
}
