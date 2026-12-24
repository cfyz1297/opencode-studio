import React, { useState } from "react"
import { KeyRound, Sparkles, ShieldCheck } from "lucide-react"
import { Button, Field } from "./ui"
import { useApp, useT } from "../appStore"

export default function LoginScreen({ notice }: { notice?: string | null }) {
  const t = useT()
  const login = useApp((state) => state.login)
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!code.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await login(code.trim())
    } catch (err: any) {
      setError(err?.code === "rate_limited" ? t("Too many attempts. Try again later.") : (err?.message || t("Code is invalid or expired")))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-logo"><img src="/icons/icon.svg" alt="" width={56} height={56} /></div>
        <h1>{t("Sign in to OpenCode Studio")}</h1>
        <p className="muted">{t("Paste the one-time login code from the host terminal, or open the full login link printed by the host. The code is valid for 5 minutes.")}</p>
        {notice ? <div className="auth-notice">{notice}</div> : null}
        <form onSubmit={submit} className="auth-form">
          <Field label={t("Login code")}>
            <div className="input-with-icon">
              <KeyRound size={16} />
              <input
                autoFocus
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="••••••••••••••••••••"
                aria-label={t("Login code")}
              />
            </div>
          </Field>
          {error ? <div className="error-banner" role="alert">{error}</div> : null}
          <Button type="submit" variant="primary" busy={busy} disabled={!code.trim()} className="auth-submit">{t("Sign in")}</Button>
        </form>
        <div className="auth-hint">
          <ShieldCheck size={14} />
          <span>{t("This browser is not signed in to the local studio host.")}</span>
        </div>
        <p className="auth-small">{t("Open the link printed in the terminal where you ran opencode-studio start, or run opencode-studio open to get a fresh link.")}</p>
        <a className="btn btn-ghost auth-demo" href="#/demo"><Sparkles size={15} />{t("Try the demo")}</a>
      </div>
    </div>
  )
}
