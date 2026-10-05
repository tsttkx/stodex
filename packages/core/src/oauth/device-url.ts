export function resolveVerificationUrl(server: string, verification: string) {
  // Older Console servers return a path relative to their deployment prefix.
  const address = verification.startsWith("/") ? `${server}${verification}` : verification
  const url = new URL(address)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Device verification URL must use HTTP or HTTPS")
  }
  return url.href
}
