// Pure validation and visibility for OpenCode forms (permission prompts are separate).

export function isFieldVisible(field, fields, answer) {
  if (field.hidden === true) return false
  if (!field.when || field.when.length === 0) return true
  return field.when.every((cond) => {
    const index = fields.findIndex((item) => item.key === cond.key)
    if (index === -1) return false
    const current = answer?.[cond.key]
    if (current === undefined || current === null || (Array.isArray(current) && current.length === 0)) return false
    if (cond.op === "eq") {
      if (Array.isArray(current)) return current.includes(cond.value)
      return current === cond.value
    }
    if (cond.op === "neq") {
      if (Array.isArray(current)) return !current.includes(cond.value)
      return current !== cond.value
    }
    return false
  })
}

export function isEmptyAnswer(value) {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)
}

export function validateFormAnswer(fields, answer) {
  const errors = {}
  for (const field of fields) {
    if (field.type === "external") continue
    const visible = isFieldVisible(field, fields, answer)
    const value = answer?.[field.key]
    // Inactive/hidden fields are not required or answerable (see @opencode/schema Form.Field).
    if (!visible) continue
    if (isEmptyAnswer(value)) {
      if (field.required === true) errors[field.key] = "required"
      else if (field.type === "multiselect" && Array.isArray(value) && field.minItems !== undefined && value.length < field.minItems) errors[field.key] = "minItems"
      continue
    }
    switch (field.type) {
      case "string": {
        if (typeof value !== "string") { errors[field.key] = "type"; break }
        if (field.minLength !== undefined && value.length < field.minLength) errors[field.key] = "minLength"
        else if (field.maxLength !== undefined && value.length > field.maxLength) errors[field.key] = "maxLength"
        else if (field.pattern) {
          try { if (!new RegExp(field.pattern, "u").test(value)) errors[field.key] = "pattern" } catch { /* server owns pattern validity */ }
        } else if (field.format === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) errors[field.key] = "format"
        else if (field.format === "uri" && !/^[a-z][a-z0-9+.-]*:/i.test(value)) errors[field.key] = "format"
        break
      }
      case "number":
      case "integer": {
        if (typeof value !== "number" || !Number.isFinite(value)) { errors[field.key] = "type"; break }
        if (field.type === "integer" && !Number.isInteger(value)) { errors[field.key] = "type"; break }
        if (field.minimum !== undefined && value < field.minimum) errors[field.key] = "minimum"
        else if (field.maximum !== undefined && value > field.maximum) errors[field.key] = "maximum"
        break
      }
      case "boolean":
        if (typeof value !== "boolean") errors[field.key] = "type"
        break
      case "multiselect": {
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) { errors[field.key] = "type"; break }
        if (field.minItems !== undefined && value.length < field.minItems) errors[field.key] = "minItems"
        else if (field.maxItems !== undefined && value.length > field.maxItems) errors[field.key] = "maxItems"
        break
      }
      default:
        break
    }
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

export function initialFormAnswer(fields) {
  const answer = {}
  for (const field of fields) {
    if (field.type === "external") continue
    if (field.default !== undefined) answer[field.key] = field.default
    else if (field.type === "multiselect") answer[field.key] = []
    else if (field.type === "boolean") answer[field.key] = false
  }
  return answer
}

// Keep selected options and replace the typed "Other" value instead of accumulating every keystroke.
export function withCustomMultiselect(options, selected, customText) {
  const optionValues = new Set((options || []).map((option) => option?.value).filter((value) => typeof value === "string"))
  const chosen = Array.isArray(selected) ? selected.filter((value) => optionValues.has(value)) : []
  const custom = String(customText ?? "").trim()
  return custom ? [...new Set([...chosen, custom])] : chosen
}

export function safeExternalUrl(value) {
  if (typeof value !== "string" || !value.trim()) return ""
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : ""
  } catch {
    return ""
  }
}
