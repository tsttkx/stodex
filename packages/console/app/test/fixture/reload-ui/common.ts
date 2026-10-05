import { query } from "@solidjs/router"

export const queryBillingInfo = query(async (workspaceID: string) => {
  const response = await fetch(`/fixture/billing?workspace=${workspaceID}`)
  if (!response.ok) throw new Error("Fixture billing unavailable")
  const info = await response.json()
  return { ...info, timeReloadError: info.timeReloadError ? new Date(info.timeReloadError) : null }
}, "fixture.billing")
