import type { AddressFamily, LookupAddress } from "axios"
import { lookup } from "node:dns"
import { isIP } from "node:net"

/** Claude Code's SSRF policy for project-configured HTTP hooks. */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return isBlockedV4(address)
  if (version === 6) return isBlockedV6(address)
  return false
}

function isBlockedV4(address: string): boolean {
  const parts = address.split(".").map(Number)
  const [a, b] = parts
  if (parts.length !== 4 || a === undefined || b === undefined || parts.some((part) => Number.isNaN(part))) return false

  if (a === 127) return false
  if (a === 0) return true
  if (a === 10) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 192 && b === 168) return true
  return false
}

function isBlockedV6(address: string): boolean {
  const lower = address.toLowerCase()
  if (lower === "::1") return false
  if (lower === "::") return true
  if (expandIPv6Groups(lower)?.every((group) => group === 0)) return true

  const mapped = extractMappedIPv4(lower)
  if (mapped !== undefined) return isBlockedV4(mapped)
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true

  const first = lower.split(":")[0]
  return first !== undefined && first.length === 4 && first >= "fe80" && first <= "febf"
}

function expandIPv6Groups(address: string): number[] | undefined {
  const dotted = address.includes(".")
  const lastColon = address.lastIndexOf(":")
  const octets = dotted
    ? address
        .slice(lastColon + 1)
        .split(".")
        .map(Number)
    : []
  if (dotted && (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)))
    return undefined
  const tailHextets = dotted ? [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]] : []
  const input = dotted ? address.slice(0, lastColon) : address
  const doubleColon = input.indexOf("::")
  const head = (doubleColon === -1 ? input : input.slice(0, doubleColon)).split(":").filter(Boolean)
  const tail = (doubleColon === -1 ? "" : input.slice(doubleColon + 2)).split(":").filter(Boolean)
  const fill = 8 - tailHextets.length - head.length - tail.length
  if (fill < 0) return undefined
  const groups = [...head, ...Array.from({ length: fill }, () => "0"), ...tail].map((part) => Number.parseInt(part, 16))
  if (groups.some((part) => Number.isNaN(part) || part < 0 || part > 0xffff)) return undefined
  groups.push(...tailHextets)
  return groups.length === 8 ? groups : undefined
}

function extractMappedIPv4(address: string): string | undefined {
  const groups = expandIPv6Groups(address)
  if (
    !groups ||
    groups[0] !== 0 ||
    groups[1] !== 0 ||
    groups[2] !== 0 ||
    groups[3] !== 0 ||
    groups[4] !== 0 ||
    groups[5] !== 0xffff
  )
    return undefined
  return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
}

export function ssrfGuardedLookup(
  hostname: string,
  options: object,
  callback: (error: Error | null, address: LookupAddress | LookupAddress[], family?: AddressFamily) => void,
): void {
  const wantsAll = "all" in options && options.all === true
  const version = isIP(hostname)
  if (version !== 0) {
    if (isBlockedAddress(hostname)) {
      callback(ssrfError(hostname, hostname), "")
      return
    }
    const family = version === 6 ? 6 : 4
    callback(null, wantsAll ? [{ address: hostname, family }] : hostname, wantsAll ? undefined : family)
    return
  }

  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) {
      callback(error, "")
      return
    }
    const blocked = addresses.find((address) => isBlockedAddress(address.address))
    if (blocked) {
      callback(ssrfError(hostname, blocked.address), "")
      return
    }
    const first = addresses[0]
    if (!first) {
      callback(Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND", hostname }), "")
      return
    }
    if (wantsAll) {
      callback(
        null,
        addresses.map((address) => ({ address: address.address, family: address.family === 6 ? 6 : 4 })),
      )
      return
    }
    callback(null, first.address, first.family === 6 ? 6 : 4)
  })
}

function ssrfError(hostname: string, address: string): NodeJS.ErrnoException {
  return Object.assign(
    new Error(
      `HTTP hook blocked: ${hostname} resolves to ${address} (private/link-local address). Loopback (127.0.0.1, ::1) is allowed for local dev.`,
    ),
    { code: "ERR_HTTP_HOOK_BLOCKED_ADDRESS", hostname, address },
  )
}
