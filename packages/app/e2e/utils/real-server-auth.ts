import { Buffer } from "node:buffer"

export function realServerHeaders() {
  const password = process.env.STODEX_E2E_PASSWORD
  if (password === undefined) return undefined
  return {
    authorization: `Basic ${Buffer.from(`${process.env.STODEX_E2E_USERNAME ?? "stodex"}:${password}`).toString("base64")}`,
  }
}
