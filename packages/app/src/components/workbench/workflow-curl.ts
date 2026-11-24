import type { Workbench } from "@stodex-ai/schema/workbench"

export function parseWorkflowCurl(command: string): { url: string; config: Workbench.HttpConfig } {
  const source = command.replace(/\\\r?\n/g, " ").trim()
  const token = /(?:[^\s'"\\]+|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/y
  const words: string[] = []
  while (token.lastIndex < source.length) {
    if (/\s/.test(source[token.lastIndex])) {
      token.lastIndex++
      continue
    }
    const match = token.exec(source)
    if (!match) throw new Error("Invalid cURL quoting")
    words.push(match[0].replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
      (_, single, double, bare) => single ?? double?.replace(/\\(["\\$])/g, "$1") ?? bare))
  }
  if (!/^curl(?:\.exe)?$/i.test(words.shift() ?? "")) throw new Error("Enter a cURL command")
  const headers: Workbench.HttpPair[] = []
  const data: string[] = []
  let url = ""
  let method: Workbench.HttpMethod | undefined
  let authorization: Workbench.HttpConfig["authorization"]
  let connect: number | undefined
  for (const [index, word] of words.entries()) {
    if (!word) continue
    const flag = word.startsWith("--") ? word.split("=")[0] : word
    const value = () => {
      if (flag !== word) return word.slice(flag.length + 1)
      const next = words[index + 1]
      if (next === undefined) throw new Error("Missing cURL option value")
      words[index + 1] = ""
      return next
    }
    switch (flag) {
      case "-X": case "--request": {
        const name = value().toUpperCase()
        method = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].find((item): item is Workbench.HttpMethod => item === name)
        if (!method) throw new Error("Unsupported request method")
        break
      }
      case "-H": case "--header": {
        const header = value()
        const colon = header.indexOf(":")
        if (colon <= 0) throw new Error("Expected a header name and value")
        headers.push({ key: header.slice(0, colon).trim(), value: header.slice(colon + 1).trim() })
        break
      }
      case "-I": case "--head": method = "HEAD"; break
      case "-u": case "--user": {
        const credential = value()
        const colon = credential.indexOf(":")
        if (colon < 0) throw new Error("Basic authentication needs a username and password")
        authorization = { type: "basic", username: credential.slice(0, colon), value: credential.slice(colon + 1) }
        break
      }
      case "--connect-timeout": {
        connect = Number(value())
        if (!Number.isInteger(connect) || connect < 1 || connect > 600) throw new Error("Invalid connect timeout")
        break
      }
      case "--json":
        headers.push({ key: "Content-Type", value: "application/json" })
        // The remaining argument is a literal request body.
      case "-d": case "--data": case "--data-raw": case "--data-binary": {
        const body = value()
        if (flag !== "--data-raw" && body.startsWith("@")) throw new Error("cURL file bodies require a workflow variable")
        data.push(body)
        break
      }
      case "--url": url = value(); break
      default:
        if (!url && /^https?:\/\//i.test(word)) {
          url = word
          break
        }
        throw new Error("Unsupported cURL option")
    }
  }
  if (!URL.canParse(url) || !/^https?:\/\//i.test(url)) throw new Error("Enter an HTTP(S) URL")
  const text = data.join("&")
  const json = headers.findLast(({ key }) => key.toLowerCase() === "content-type")?.value.includes("application/json")
  return {
    url,
    config: {
      method: method ?? (data.length ? "POST" : "GET"),
      headers,
      ...(authorization ? { authorization } : {}),
      ...(data.length ? { body: { type: json ? "json" : "raw", text } } : {}),
      ...(connect ? { timeout: { connect, read: 60, write: 30 } } : {}),
    },
  }
}
