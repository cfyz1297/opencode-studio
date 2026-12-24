// Localize known OpenCode tool form strings without touching arbitrary user/model text.
export function translateFormText(language, text, translate) {
  if (!text) return ""
  if (language === "ru") {
    const allowVia = /^Allow search via (.+)$/.exec(text)
    if (allowVia) return "Разрешить поиск через " + allowVia[1]
    const doneOnce = /^Choose Done once (.+) is added in OpenCode Secrets\.$/.exec(text)
    if (doneOnce) return "Нажмите «Готово», когда " + doneOnce[1] + " будет добавлен в OpenCode Secrets."
    const provide = /^Provide (.+)$/.exec(text)
    if (provide) return "Укажите " + provide[1]
  }
  return translate(text)
}
