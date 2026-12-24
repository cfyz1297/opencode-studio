import React, { useEffect, useMemo, useRef } from "react"
import MarkdownIt from "markdown-it"
import DOMPurify from "dompurify"
import { copyText } from "../util"
import { useApp } from "../appStore"
import { translate } from "../i18n"
import hljs from "highlight.js/lib/core"
import javascript from "highlight.js/lib/languages/javascript"
import typescript from "highlight.js/lib/languages/typescript"
import python from "highlight.js/lib/languages/python"
import bash from "highlight.js/lib/languages/bash"
import shell from "highlight.js/lib/languages/shell"
import json from "highlight.js/lib/languages/json"
import diff from "highlight.js/lib/languages/diff"
import css from "highlight.js/lib/languages/css"
import xml from "highlight.js/lib/languages/xml"
import yaml from "highlight.js/lib/languages/yaml"
import sql from "highlight.js/lib/languages/sql"
import rust from "highlight.js/lib/languages/rust"
import go from "highlight.js/lib/languages/go"
import java from "highlight.js/lib/languages/java"
import cpp from "highlight.js/lib/languages/cpp"
import c from "highlight.js/lib/languages/c"
import markdown from "highlight.js/lib/languages/markdown"
import ini from "highlight.js/lib/languages/ini"

const registered = { javascript, typescript, python, bash, shell, json, diff, css, xml, yaml, sql, rust, go, java, cpp, c, markdown, ini }
for (const [name, language] of Object.entries(registered)) hljs.registerLanguage(name, language)
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" })
hljs.registerAliases(["ts", "tsx"], { languageName: "typescript" })
hljs.registerAliases(["sh", "zsh", "console"], { languageName: "bash" })
hljs.registerAliases(["html", "svg", "vue"], { languageName: "xml" })
hljs.registerAliases(["yml"], { languageName: "yaml" })
hljs.registerAliases(["py"], { languageName: "python" })
hljs.registerAliases(["md"], { languageName: "markdown" })
hljs.registerAliases(["c++", "cc", "hpp"], { languageName: "cpp" })

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
})

md.renderer.rules.fence = (tokens, idx, options, env) => {
  const token = tokens[idx]
  const info = token.info ? token.info.trim().split(/\s+/g)[0] : ""
  const name = info.toLowerCase()
  const code = token.content
  let html
  if (name && hljs.getLanguage(name)) {
    try { html = hljs.highlight(code, { language: name, ignoreIllegals: true }).value } catch { html = escapeHtml(code) }
  } else if (!name && /^[\s]*[{[][\s\S]*[}\]][\s]*$/.test(code) && code.length < 40000) {
    try { html = hljs.highlight(code, { language: "json", ignoreIllegals: true }).value } catch { html = escapeHtml(code) }
  } else {
    html = escapeHtml(code)
  }
  const label = name ? '<span class="code-lang">' + escapeHtml(name) + "</span>" : ""
  const copyLabel = escapeHtml((env as any)?.codeLabels?.copy || "Copy")
  return '<div class="code-block">' + label + '<button type="button" class="code-copy-btn">' + copyLabel + '</button><pre class="hljs"><code>' + html + "</code></pre></div>\n"
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]))
}

const defaultLinkOpen = md.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options))
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  token.attrSet("target", "_blank")
  token.attrSet("rel", "noopener noreferrer nofollow")
  return defaultLinkOpen(tokens, idx, options, env, self)
}
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const src = String(token.attrGet("src") || "")
  if (!/^(https?:|data:image\/|blob:)/i.test(src)) {
    token.attrSet("src", "")
  }
  token.attrSet("loading", "lazy")
  token.attrSet("referrerpolicy", "no-referrer")
  return self.renderToken(tokens, idx, options)
}

const PURIFY_CONFIG = {
  FORBID_TAGS: ["style", "form", "input", "textarea", "select", "option", "iframe", "object", "embed", "link", "meta", "base"],
  FORBID_ATTR: ["style", "srcset", "formaction", "action", "ping", "onerror", "onclick", "onload", "onmouseover"],
  ALLOW_DATA_ATTR: false,
}

export function renderMarkdown(text, language = "en") {
  const source = String(text ?? "")
    .replace(/<system-update>/g, "&lt;system-update&gt;")
    .replace(/<\/system-update>/g, "&lt;/system-update&gt;")
  return DOMPurify.sanitize(md.render(source, { codeLabels: { copy: translate(language, "Copy") } }), PURIFY_CONFIG)
}

function Markdown({ text, className = "" }: { text: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const language = useApp((state) => state.prefs.language)
  const html = useMemo(() => renderMarkdown(text, language), [text, language])
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement
      const button = target.closest?.(".code-copy-btn") as HTMLElement | null
      if (button) {
        const block = button.closest(".code-block")
        const code = block?.querySelector("code")?.textContent || ""
        copyText(code).then((ok) => {
          if (!ok) return
          const old = button.textContent
          button.textContent = translate(language, "Copied")
          setTimeout(() => { if (button.isConnected) button.textContent = old }, 1200)
        }).catch(() => {})
      }
    }
    root.addEventListener("click", onClick)
    return () => root.removeEventListener("click", onClick)
  }, [language])
  return <div ref={ref} className={"md " + className} dangerouslySetInnerHTML={{ __html: html }} />
}

export default React.memo(Markdown)
