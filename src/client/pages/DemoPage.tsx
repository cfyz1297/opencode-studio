import React, { useEffect, useRef, useState } from "react"
import { ArrowLeft, Play, RotateCcw, Sparkles } from "lucide-react"
import { useT } from "../appStore"
import MessageView from "../components/MessageView"
import PermissionCard from "../components/PermissionCard"
import FormCard from "../components/FormCard"
import { Button } from "../components/ui"

const DIFF = "@@ -1,3 +1,3 @@\n-export function greet(name) {\n-  return 'Hello ' + name\n-}\n+export function greet(name) {\n+  return 'Hello, ' + name + '!'\n+}"

function demoMessages() {
  const now = Date.now()
  return [
    { id: "demo-user-1", type: "user", time: { created: now }, text: "Fix the failing test in src/greeting.js and add a test for empty names." },
    {
      id: "demo-assistant-1", type: "assistant", agent: "build", model: { providerID: "demo", id: "demo-model" },
      time: { created: now + 1000, firstToken: now + 1300, streamed: now + 1800, completed: now + 4000 },
      content: [
        { type: "reasoning", text: "Let me look at the greeting module and its test first. The expected format probably includes a comma and an exclamation mark, and an empty name should fall back to something sensible.", time: { created: now + 1000, completed: now + 2400 } },
        { type: "text", text: "I will inspect the module and the failing test first." },
        { type: "tool", id: "demo-tool-1", name: "read", executed: true, time: { created: now + 2500, ran: now + 2550, completed: now + 2700 }, state: { status: "completed", input: { path: "src/greeting.js" }, content: [{ type: "text", text: "export function greet(name) {\n  return 'Hello ' + name\n}\n" }] } },
        { type: "tool", id: "demo-tool-2", name: "shell", executed: true, time: { created: now + 2800, ran: now + 2850, completed: now + 3300 }, state: { status: "completed", input: { command: "npm test -- greeting" }, metadata: { exit: 1 }, content: [{ type: "text", text: "FAIL test/greeting.test.js\n  x formats a name (expected 'Hello, Ada!' got 'Hello Ada')\n\nTests: 1 failed, 2 passed" }] } },
        { type: "text", text: "The test expects **Hello, Ada!** - I will fix the formatter and handle an empty name." },
      ],
      finish: "tool-calls", cost: 0.0012, tokens: { input: 4280, output: 312, reasoning: 180, cache: { read: 1024, write: 0 } },
    },
  ]
}

const EDIT_MESSAGE = {
  id: "demo-assistant-2", type: "assistant", agent: "build", model: { providerID: "demo", id: "demo-model" },
  content: [
    { type: "tool", id: "demo-tool-3", name: "edit", executed: true, time: { created: Date.now() - 2000, ran: Date.now() - 1900, completed: Date.now() - 1200 }, state: {
      status: "completed", input: { path: "src/greeting.js", oldString: "return 'Hello ' + name", newString: "return name ? 'Hello, ' + name + '!' : 'Hello!'" },
      metadata: { files: [{ file: "src/greeting.js", additions: 1, deletions: 1, status: "modified", patch: DIFF }] },
      content: [{ type: "text", text: "Edited src/greeting.js" }],
    } },
    { type: "tool", id: "demo-tool-4", name: "write", executed: true, time: { created: Date.now() - 1000, ran: Date.now() - 900, completed: Date.now() - 500 }, state: {
      status: "completed", input: { path: "test/greeting.test.js", content: "import { greet } from '../src/greeting.js'\n\ntest('greets empty names', () => {\n  expect(greet('')).toBe('Hello!')\n})" },
      metadata: { files: [{ file: "test/greeting.test.js", additions: 4, deletions: 0, status: "added", patch: "@@ -0,0 +1,4 @@\n+import { greet } from '../src/greeting.js'\n+\n+test('greets empty names', () => {\n+  expect(greet('')).toBe('Hello!')\n+})" }] },
      content: [{ type: "text", text: "Created test/greeting.test.js" }],
    } },
    { type: "text", text: "The fix and a new test are ready. I need your approval before touching the test file." },
  ],
  time: { created: Date.now() - 2500, completed: Date.now() - 300 }, finish: "stop", cost: 0.0008, tokens: { input: 5120, output: 420, reasoning: 0, cache: { read: 2048, write: 0 } },
}

const FINAL_MESSAGE = {
  id: "demo-assistant-3", type: "assistant", agent: "build", model: { providerID: "demo", id: "demo-model" },
  content: [
    { type: "tool", id: "demo-tool-5", name: "shell", executed: true, time: { created: Date.now() - 900, ran: Date.now() - 800, completed: Date.now() - 500 }, state: { status: "completed", input: { command: "npm test -- greeting" }, metadata: { exit: 0 }, content: [{ type: "text", text: "PASS test/greeting.test.js\n  ok formats a name\n  ok greets empty names\n\nTests: 3 passed" }] } },
    { type: "text", text: "Done. The greet function now formats names as **Hello, Name!**, handles an empty name with a fallback, and the new test passes.\n\nChanged files:\n- src/greeting.js — fixed the greeting format\n- test/greeting.test.js — added the empty-name test" },
  ],
  time: { created: Date.now() - 1000, completed: Date.now() - 100 }, finish: "stop", cost: 0.0006, tokens: { input: 5600, output: 210, reasoning: 0, cache: { read: 3072, write: 0 } },
}

export default function DemoPage({ onBack }: { onBack: () => void }) {
  const t = useT()
  const [step, setStep] = useState(0)
  const [messages, setMessages] = useState<any[]>([])
  const [permission, setPermission] = useState<any | null>(null)
  const [form, setForm] = useState<any | null>(null)
  const [formAnswer, setFormAnswer] = useState<string | null>(null)
  const timerRef = useRef<any>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const reset = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setStep(0); setMessages([]); setPermission(null); setForm(null); setFormAnswer(null)
  }

  useEffect(() => {
    reset()
    return () => { if (timerRef.current) clearTimeout(timerRef.current) }
  }, [])

  const play = () => {
    reset()
    const base = demoMessages()
    setMessages([base[0]])
    timerRef.current = setTimeout(() => { setMessages(base); setStep(1) }, 500)
  }

  useEffect(() => {
    if (step !== 1) return
    timerRef.current = setTimeout(() => {
      setMessages((previous) => [...previous, EDIT_MESSAGE])
      setPermission({ id: "demo-perm", sessionID: "demo", action: "edit", resources: ["test/greeting.test.js"], save: ["test/greeting.test.js"], message: "The agent wants to create a new test file." })
      setStep(2)
    }, 1400)
    return () => clearTimeout(timerRef.current)
  }, [step])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages, permission, form, formAnswer])

  const replyPermission = async (decision: "once" | "always" | "reject", message?: string) => {
    setPermission(null)
    if (decision === "reject") {
      setMessages((previous) => [...previous, { id: "demo-reject", type: "user", time: { created: Date.now() }, text: message || "Not now." }])
      setStep(4)
      return
    }
    setMessages((previous) => [...previous, FINAL_MESSAGE])
    setForm({ id: "demo-form", sessionID: "demo", title: "Next step", fields: [{ key: "q0", title: "Commit the fix?", description: "Should I commit this change on a new branch?", type: "string", required: true, options: [{ value: "Yes, commit it", label: "Yes, commit it", description: "Create a branch and commit" }, { value: "No, leave it uncommitted", label: "No, leave it uncommitted", description: "Keep working tree changes" }], custom: false }] })
    setStep(3)
  }

  const replyForm = async (answer: Record<string, any>) => {
    setFormAnswer(String(answer.q0 || Object.values(answer)[0] || ""))
    setForm(null)
    setStep(4)
  }

  return (
    <div className="demo-page">
      <header className="demo-header">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}><ArrowLeft size={15} />{t("Back")}</button>
        <div className="demo-title"><Sparkles size={16} /><span>{t("Demo conversation")}</span></div>
        <div className="demo-actions">
          {step === 0 || step === 4 ? <Button size="sm" variant="primary" onClick={play}><Play size={14} />{step === 4 ? t("Restart demo") : t("Play demo")}</Button> : null}
          <Button size="sm" variant="ghost" onClick={reset}><RotateCcw size={14} />{t("Reset")}</Button>
        </div>
      </header>
      <div className="demo-banner">{t("This is an offline demo. Messages are scripted and nothing is sent anywhere.")}</div>
      <div className="demo-scroll">
        <div className="chat-column">
          {messages.length === 0 && step === 0 ? (
            <div className="demo-start">
              <img src="/icons/icon.svg" alt="" width={52} height={52} />
              <h2>{t("Demo mode")}</h2>
              <p className="muted">{t("Explore the interface with a scripted conversation — no server or API key needed.")}</p>
              <Button variant="primary" onClick={play}><Play size={15} />{t("Play demo")}</Button>
            </div>
          ) : null}
          {messages.map((message) => (
            <MessageView key={message.id} message={message} busy={false} />
          ))}
          {permission ? <PermissionCard request={permission} onReply={replyPermission} /> : null}
          {form ? <FormCard form={form} onSubmit={replyForm} onCancel={async () => { setForm(null); setStep(4) }} /> : null}
          {formAnswer ? <div className="demo-answer"><strong>{t("Your answer")}:</strong> {formAnswer}</div> : null}
          {step === 4 ? <div className="demo-done"><Sparkles size={16} />{t("Demo finished")}</div> : null}
          <div ref={bottomRef} className="chat-bottom-space" />
        </div>
      </div>
    </div>
  )
}
