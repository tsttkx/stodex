export function webEditorUrl(directory: string, file: string) {
  const path = file.replaceAll("\\", "/")
  const absolute = /^(?:[A-Za-z]:\/|\/)/.test(path)
    ? path
    : `${directory.replaceAll("\\", "/").replace(/\/$/, "")}/${path}`
  const url = new URL("vscode://file/")
  url.pathname = absolute.startsWith("/") ? absolute : `/${absolute}`
  return url.href
}
