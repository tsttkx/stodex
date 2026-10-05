const STRIP_PATTERN = new RegExp(
  "[\u202A-\u202E\u2066-\u2069]|" + "[\u200B-\u200F\uFEFF]|" + "[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]",
  "g",
)
const LINE_SEPARATOR_PATTERN = /[\u2028\u2029\u0085]/g

export function stripUntrustedControl(value: string) {
  return value.replace(STRIP_PATTERN, "").replace(LINE_SEPARATOR_PATTERN, " ")
}

export * as StripUntrusted from "./strip-untrusted"
