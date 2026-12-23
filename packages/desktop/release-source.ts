// Production installers and the desktop update checker must use the same Releases repository.
export function releaseSource(channel: "prod" | "beta" | "dev") {
  return {
    provider: "github" as const,
    owner: "tsttkx",
    repo: channel === "beta" ? "tech-beta" : "stodex-releases",
    channel: "latest",
  }
}

export function requireWindowsSigner(env: NodeJS.ProcessEnv) {
  const configured = env.GITHUB_ACTIONS === "true" && [
    env.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME,
    env.AZURE_TRUSTED_SIGNING_ENDPOINT,
    env.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE,
    env.STODEX_WINDOWS_PUBLISHER,
  ].every(item => !!item?.trim())
  if (!configured) throw new Error("Windows release requires Azure signing and STODEX_WINDOWS_PUBLISHER. Use STODEX_DESKTOP_UNSIGNED=1 only for local review.")
}
