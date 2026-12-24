// Version helpers for the managed OpenCode binary and the app update check.

export function parseVersion(value) {
  const text = String(value ?? "")
  const match = /v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] || "" }
}

export function compareVersions(a, b) {
  const left = typeof a === "string" ? parseVersion(a) : a
  const right = typeof b === "string" ? parseVersion(b) : b
  if (!left && !right) return 0
  if (!left) return -1
  if (!right) return 1
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  return left.prerelease < right.prerelease ? -1 : 1
}

export function extractOpencodeVersion(output) {
  const parsed = parseVersion(output)
  return parsed ? parsed.major + "." + parsed.minor + "." + parsed.patch + (parsed.prerelease ? "-" + parsed.prerelease : "") : null
}
