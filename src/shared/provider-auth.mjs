// OpenCode exposes the console account sign-in on the "opencode" integration while
// OpenCode Go ships only key/env methods, so surface the account method on Go too.
export function connectMethodsForIntegration(integration, integrations) {
  const methods = Array.isArray(integration?.methods) ? [...integration.methods] : []
  if (integration?.id !== "opencode-go" || methods.some((item) => item?.type === "oauth")) return methods
  const accounts = (Array.isArray(integrations) ? integrations : []).find((item) => item?.id === "opencode")
  const account = Array.isArray(accounts?.methods) ? accounts.methods.find((item) => item?.type === "oauth") : null
  if (account) methods.unshift({ ...account, integrationID: "opencode" })
  return methods
}
