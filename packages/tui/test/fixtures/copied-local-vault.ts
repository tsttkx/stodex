import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const directory = process.env.CLAUDE_CONFIG_DIR
assert.ok(directory)
const source = join(import.meta.dir, "../../src-ccb")
const passphrase = "isolated-local-vault-fixture-passphrase"
process.env.CLAUDE_LOCAL_VAULT_PASSPHRASE = passphrase
const fixtureModule = `
const values = new Map([['existing', 'existing-keychain-secret'], ['__index__', '["existing"]']])
export class Entry {
  constructor(service, account) {
    if (service !== 'claude-code-local-vault') throw new Error('Wrong keychain service')
    this.account = account
  }
  getPassword() { return values.get(this.account) ?? null }
  setPassword(value) { values.set(this.account, value) }
  deletePassword() { return values.delete(this.account) }
}
`
const cases = [
  ["missing", undefined],
  ["bad-export", "export const Entry = 3"],
  ["missing-get", fixtureModule + "\ndelete Entry.prototype.getPassword"],
  ["invalid-set", fixtureModule + "\nEntry.prototype.setPassword = false"],
  ["invalid-delete", fixtureModule + "\nEntry.prototype.deletePassword = null"],
  ["valid", fixtureModule],
  [
    "valid-instance-methods",
    fixtureModule.replace(
      "this.account = account",
      `this.account = account
    this.getPassword = () => values.get(account) ?? null
    this.setPassword = value => values.set(account, value)
    this.deletePassword = () => values.delete(account)`,
    ) +
      "\ndelete Entry.prototype.getPassword\ndelete Entry.prototype.setPassword\ndelete Entry.prototype.deletePassword",
  ],
  [
    "invalid-instance-method",
    fixtureModule.replace("this.account = account", "this.account = account; this.getPassword = false"),
  ],
  ["bad-get-result", fixtureModule + "\nEntry.prototype.getPassword = () => 3"],
  ["bad-delete-result", fixtureModule + '\nEntry.prototype.deletePassword = () => "true"'],
] as const

for (const [name, implementation] of cases) {
  const root = join(directory, name)
  const target = join(root, "services/localVault")
  await mkdir(target, { recursive: true })
  // Exercise the unmodified production modules with isolated optional-package
  // resolution. The fixture keyring never accesses the user's OS keychain.
  await Bun.write(join(target, "keychain.ts"), Bun.file(join(source, "services/localVault/keychain.ts")))
  await Bun.write(join(target, "store.ts"), Bun.file(join(source, "services/localVault/store.ts")))
  await Bun.write(
    join(root, "utils/log.js"),
    `export { logError } from ${JSON.stringify(pathToFileURL(join(source, "utils/log.ts")).href)}`,
  )
  if (implementation !== undefined) {
    await Bun.write(
      join(root, "node_modules/@napi-rs/keyring/package.json"),
      JSON.stringify({ name: "@napi-rs/keyring", type: "module", exports: "./index.js" }),
    )
    await Bun.write(join(root, "node_modules/@napi-rs/keyring/index.js"), implementation)
  }
  process.env.CLAUDE_CONFIG_DIR = join(root, "config")
  const keychain: typeof import("../../src-ccb/services/localVault/keychain") = await import(
    pathToFileURL(join(target, "keychain.ts")).href
  )
  const store: typeof import("../../src-ccb/services/localVault/store") = await import(
    pathToFileURL(join(target, "store.ts")).href
  )
  const file = join(process.env.CLAUDE_CONFIG_DIR, "local-vault.enc.json")
  if (name === "valid" || name === "valid-instance-methods") {
    assert.equal(await store.getSecret("existing"), "existing-keychain-secret")
    await store.setSecret("fixture", "keychain-secret")
    assert.equal(await store.getSecret("fixture"), "keychain-secret")
    assert.deepEqual(await store.listKeys(), ["existing", "fixture"])
    assert.equal(await store.deleteSecret("fixture"), true)
    assert.equal(await store.getSecret("existing"), "existing-keychain-secret")
    assert.equal(await Bun.file(file).exists(), false)
    continue
  }
  if (name === "bad-get-result" || name === "bad-delete-result") {
    await Bun.write(file, Bun.file(join(directory, "missing/config/local-vault.enc.json")))
    if (name === "bad-get-result") {
      await assert.rejects(keychain.tryKeychain.get("fixture"), keychain.KeychainUnavailableError)
      assert.equal(await store.getSecret("fixture"), "encrypted-fixture-secret")
      assert.deepEqual(await store.listKeys(), ["fixture"])
      continue
    }
    await assert.rejects(keychain.tryKeychain.delete("fixture"), keychain.KeychainUnavailableError)
    assert.equal(await store.deleteSecret("fixture"), true)
    assert.equal(JSON.parse(await readFile(file, "utf8")).fixture, undefined)
    continue
  }
  await assert.rejects(keychain.tryKeychain.get("fixture"), keychain.KeychainUnavailableError)
  await store.setSecret("fixture", "encrypted-fixture-secret")
  assert.equal(await store.getSecret("fixture"), "encrypted-fixture-secret")
  assert.deepEqual(await store.listKeys(), ["fixture"])
  const raw = await readFile(file, "utf8")
  assert.equal(raw.includes("encrypted-fixture-secret"), false)
  const encrypted = JSON.parse(raw)
  assert.equal(encrypted._version, 2)
  assert.equal(encrypted._salt.length, 32)
  assert.equal(encrypted.fixture.iv.length, 24)
  assert.equal(encrypted.fixture.tag.length, 32)
  process.env.CLAUDE_LOCAL_VAULT_PASSPHRASE = "incorrect-fixture-passphrase"
  await assert.rejects(store.getSecret("fixture"), store.LocalVaultDecryptionError)
  assert.equal(await readFile(file, "utf8"), raw)
  process.env.CLAUDE_LOCAL_VAULT_PASSPHRASE = passphrase
  if (name === "missing") continue
  assert.equal(await store.deleteSecret("fixture"), true)
  assert.equal(await store.getSecret("fixture"), null)
}
console.log("COPIED_LOCAL_VAULT_BOUNDARY_OK")
