export type EnvironmentKind = string
export type EnvironmentResource = Record<string, unknown>

export async function fetchEnvironments(): Promise<EnvironmentResource[]> {
  return []
}
