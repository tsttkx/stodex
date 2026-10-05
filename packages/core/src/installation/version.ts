declare global {
  const STODEX_VERSION: string
  const STODEX_CHANNEL: string
}

export const InstallationVersion = typeof STODEX_VERSION === "string" ? STODEX_VERSION : "local"
export const InstallationChannel = typeof STODEX_CHANNEL === "string" ? STODEX_CHANNEL : "local"
export const InstallationLocal = InstallationChannel === "local"
