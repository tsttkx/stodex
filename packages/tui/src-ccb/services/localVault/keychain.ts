/**
 * Thin wrapper around @napi-rs/keyring OS keychain.
 * If the native module is unavailable (platform not supported, module missing),
 * throws KeychainUnavailableError so that store.ts can fall back to encrypted
 * file storage.
 */

export class KeychainUnavailableError extends Error {
  constructor(reason: string) {
    super(`OS keychain not available: ${reason}`)
    this.name = 'KeychainUnavailableError'
  }
}

const SERVICE_NAME = 'claude-code-local-vault'

type KeyringEntry = {
  getPassword: () => unknown
  setPassword: (password: string) => void
  deletePassword: () => unknown
}

type KeyringModule = {
  Entry: new (service: string, account: string) => unknown
}

let _mod: KeyringModule | null | 'not-tried' = 'not-tried'

async function loadModule(): Promise<KeyringModule> {
  if (_mod !== 'not-tried') {
    if (_mod === null)
      throw new KeychainUnavailableError('module load failed previously')
    return _mod
  }
  try {
    // Optional installation: validate its contract before accessing credentials.
    const moduleName = '@napi-rs/keyring'
    const m: unknown = await import(moduleName)
    if (!isKeyringModule(m)) {
      _mod = null
      throw new KeychainUnavailableError('module does not export a compatible Entry')
    }
    _mod = m
    return m
  } catch (err: unknown) {
    if (err instanceof KeychainUnavailableError) throw err
    _mod = null
    throw new KeychainUnavailableError(
      err instanceof Error ? err.message : String(err),
    )
  }
}

function isKeyringModule(value: unknown): value is KeyringModule {
  if (!value || typeof value !== 'object' || !('Entry' in value) || typeof value.Entry !== 'function') return false
  const prototype: unknown = value.Entry.prototype
  return !!prototype && typeof prototype === 'object'
}

async function loadEntry(account: string): Promise<KeyringEntry> {
  const mod = await loadModule()
  const entry = new mod.Entry(SERVICE_NAME, account)
  if (!isKeyringEntry(entry)) {
    throw new KeychainUnavailableError('Entry does not provide compatible credential methods')
  }
  return entry
}

function isKeyringEntry(value: unknown): value is KeyringEntry {
  return !!value && typeof value === 'object' &&
    'getPassword' in value && typeof value.getPassword === 'function' &&
    'setPassword' in value && typeof value.setPassword === 'function' &&
    'deletePassword' in value && typeof value.deletePassword === 'function'
}

/**
 * Reset module cache — for testing only.
 * B2: intentionally not exported from the package's public API.
 * Only imported via the tests' mock.module() boundary.
 * @internal
 */
export function _resetKeychainModuleCache(): void {
  _mod = 'not-tried'
}

export const tryKeychain = {
  async set(account: string, value: string): Promise<void> {
    const entry = await loadEntry(account)
    entry.setPassword(value)
  },

  async get(account: string): Promise<string | null> {
    const entry = await loadEntry(account)
    const value = entry.getPassword()
    if (value === null || typeof value === 'string') return value
    throw new KeychainUnavailableError('getPassword returned an invalid value')
  },

  async delete(account: string): Promise<boolean> {
    const entry = await loadEntry(account)
    const deleted = entry.deletePassword()
    if (typeof deleted === 'boolean') return deleted
    throw new KeychainUnavailableError('deletePassword returned an invalid value')
  },

  /**
   * Keyring has no native "list all" — we maintain our own index in a
   * dedicated account named __index__.
   *
   * A3 fix: a corrupt index throws KeychainUnavailableError so the caller
   * can fall back to the file vault rather than silently returning [] and
   * stranding existing keys (they become undeletable via delete()).
   *
   * C4 note: index read-modify-write is not atomic across processes. In
   * practice /local-vault set is user-interactive (not concurrently scripted),
   * so the advisory risk is acceptable. A future version can use Bun.lock or
   * an exclusive file lock for cross-process safety.
   */
  async list(): Promise<string[]> {
    const indexEntry = await loadEntry('__index__')
    const raw = indexEntry.getPassword()
    if (raw !== null && typeof raw !== 'string') {
      throw new KeychainUnavailableError('getPassword returned an invalid index')
    }
    if (!raw) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      // A3: corrupt index — throw so caller can fall back, not silently lose key references
      throw new KeychainUnavailableError(
        'keychain index is corrupt (invalid JSON). Reset via: /local-vault list (will regenerate index on next set).',
      )
    }
    if (Array.isArray(parsed)) {
      return (parsed as unknown[]).filter(
        (x): x is string => typeof x === 'string',
      )
    }
    return []
  },

  async _addToIndex(account: string): Promise<void> {
    const indexEntry = await loadEntry('__index__')
    const existing = await this.list()
    if (!existing.includes(account)) {
      indexEntry.setPassword(JSON.stringify([...existing, account]))
    }
  },

  async _removeFromIndex(account: string): Promise<void> {
    const indexEntry = await loadEntry('__index__')
    const existing = await this.list()
    const updated = existing.filter(k => k !== account)
    indexEntry.setPassword(JSON.stringify(updated))
  },
}
