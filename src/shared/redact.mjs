// Redaction helpers shared by server logs, diagnostics and client error banners.
// Secrets are replaced before anything is written to disk, logs or reports.

const SECRET_KEY = /(pass(word|wd|phrase)?|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|^auth$)/i

const TEXT_PATTERNS = [
  // HTTP auth schemes
  [/\b(Basic|Bearer|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]"],
  // Known provider key shapes
  [/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]"],
  // userinfo in URLs
  [/(\bhttps?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, "$1[redacted]@"],
  // sensitive query parameters
  [/([?&](?:auth_token|token|password|passwd|key|api_key|apikey|secret|code|sig|signature)=)[^&\s#]+/gi, "$1[redacted]"],
  // Quoted JSON / YAML / JS fields such as {"apiKey":"secret"} or "OPENAI_API_KEY": "value".
  [/([A-Za-z0-9_.-]*(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTHORIZATION|COOKIE)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2).)*\2/gi, "$1$2[redacted]$2"],
  [/(\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|authorization|cookie|credential)\b["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2).)*\2/gi, "$1$2[redacted]$2"],
  // env-style assignments for secret-looking names
  [/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g, "$1=[redacted]"],
  // generic lowercase key=value / key: value pairs
  [/\b((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|auth|credential)\b["']?\s*[:=]\s*)(?!["']|\[redacted\])([^\s,;]+)/gi, "$1[redacted]"],
]

export function redactText(input, extraSecrets = []) {
  if (input === null || input === undefined) return ""
  let text = String(input)
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 4) text = text.split(secret).join("[redacted]")
  }
  for (const [pattern, replacement] of TEXT_PATTERNS) text = text.replace(pattern, replacement)
  return text
}

export function redactUrl(input) {
  try {
    const url = new URL(String(input))
    url.username = ""
    url.password = ""
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|secret|pass|code|auth|sig/i.test(key)) url.searchParams.set(key, "[redacted]")
    }
    return url.toString()
  } catch {
    return redactText(input)
  }
}

export function redactValue(value, key = "", extraSecrets = [], depth = 0) {
  if (depth > 8) return "[truncated]"
  if (value === null || value === undefined) return value
  if (typeof value === "string") return key && SECRET_KEY.test(key) ? "[redacted]" : redactText(value, extraSecrets)
  if (typeof value === "number" || typeof value === "boolean") return SECRET_KEY.test(key) ? "[redacted]" : value
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key, extraSecrets, depth + 1))
  if (typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === "password" || k === "key" || k === "token" || k === "authorization") out[k] = v === undefined ? v : "[redacted]"
      else out[k] = redactValue(v, k, extraSecrets, depth + 1)
    }
    return out
  }
  return String(value)
}

export function redactHeaders(headers) {
  const out = {}
  for (const [k, v] of Object.entries(headers || {})) {
    if (/authorization|cookie|set-cookie|proxy-authorization|x-api-key|api-key/i.test(k)) out[k] = "[redacted]"
    else out[k] = redactText(v)
  }
  return out
}
