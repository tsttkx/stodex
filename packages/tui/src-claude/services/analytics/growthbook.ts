/** Local-only feature boundary. No GrowthBook client or remote evaluation is loaded. */
export type GrowthBookUserAttributes = Record<string, unknown>

const overrides = new Map<string, unknown>()

export function onGrowthBookRefresh(_listener: () => void | Promise<void>) {
  return () => {}
}

export function hasGrowthBookEnvOverride(_feature: string): boolean {
  return false
}

export function getAllGrowthBookFeatures(): Record<string, unknown> {
  return Object.fromEntries(overrides)
}

export function getGrowthBookConfigOverrides(): Record<string, unknown> {
  return Object.fromEntries(overrides)
}

export function setGrowthBookConfigOverride(
  feature: string,
  value: unknown,
): void {
  overrides.set(feature, value)
}

export function clearGrowthBookConfigOverrides(): void {
  overrides.clear()
}

export function getApiBaseUrlHost(): string | undefined {
  return undefined
}

export async function initializeGrowthBook(): Promise<void> {}

export async function getFeatureValue_DEPRECATED<T>(
  feature: string,
  defaultValue: T,
): Promise<T> {
  return getFeatureValue_CACHED_MAY_BE_STALE(feature, defaultValue)
}

export function getFeatureValue_CACHED_MAY_BE_STALE<T>(
  feature: string,
  defaultValue: T,
): T {
  return overrides.has(feature) ? (overrides.get(feature) as T) : defaultValue
}

export function getFeatureValue_CACHED_WITH_REFRESH<T>(
  feature: string,
  defaultValue: T,
  _refreshIntervalMs: number,
): T {
  return getFeatureValue_CACHED_MAY_BE_STALE(feature, defaultValue)
}

export function checkStatsigFeatureGate_CACHED_MAY_BE_STALE(
  feature: string,
): boolean {
  return Boolean(overrides.get(feature))
}

export async function checkSecurityRestrictionGate(
  feature: string,
): Promise<boolean> {
  return checkStatsigFeatureGate_CACHED_MAY_BE_STALE(feature)
}

export async function checkGate_CACHED_OR_BLOCKING(
  feature: string,
): Promise<boolean> {
  return checkStatsigFeatureGate_CACHED_MAY_BE_STALE(feature)
}

export function refreshGrowthBookAfterAuthChange(): void {}
export function resetGrowthBook(): void {
  overrides.clear()
}
export async function refreshGrowthBookFeatures(): Promise<void> {}
export function setupPeriodicGrowthBookRefresh(): void {}
export function stopPeriodicGrowthBookRefresh(): void {}

export async function getDynamicConfig_BLOCKS_ON_INIT<T>(
  configName: string,
  defaultValue: T,
): Promise<T> {
  return getFeatureValue_CACHED_MAY_BE_STALE(configName, defaultValue)
}

export function getDynamicConfig_CACHED_MAY_BE_STALE<T>(
  configName: string,
  defaultValue: T,
): T {
  return getFeatureValue_CACHED_MAY_BE_STALE(configName, defaultValue)
}
