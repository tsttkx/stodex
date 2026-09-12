import { expect, test } from 'bun:test'
import { SandboxSettingsSchema } from '../src-claude/entrypoints/sandboxTypes'

test('sandbox presentation schema retains existing settings and Stodex data', () => {
  const settings = {
    enabled: false,
    type: 'host',
    enabledPlatforms: ['linux', 'macos'],
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    network: {
      allowedDomains: ['example.com'], allowManagedDomainsOnly: true,
      allowUnixSockets: ['/tmp/socket'], allowAllUnixSockets: false,
      allowLocalBinding: false, httpProxyPort: 8080, socksProxyPort: 1080,
    },
    filesystem: {
      allowWrite: ['project'], denyWrite: ['secrets'], denyRead: ['private'],
      allowRead: ['private/public'], allowManagedReadPathsOnly: true,
    },
    ignoreViolations: { read: ['test'] },
    enableWeakerNestedSandbox: false,
    enableWeakerNetworkIsolation: false,
    excludedCommands: ['example'],
    ripgrep: { command: 'rg', args: ['--hidden'] },
    hostMetadata: { source: 'project' },
  }
  expect(SandboxSettingsSchema().parse(settings)).toEqual(settings)
  expect(SandboxSettingsSchema().parse({})).toEqual({})
})

test.each([
  { enabled: 'true' },
  { enabledPlatforms: 'linux' },
  { network: { allowedDomains: '*' } },
  { network: { httpProxyPort: '8080' } },
  { filesystem: { allowWrite: [true] } },
  { filesystem: { denyRead: 15 } },
  { ignoreViolations: { read: 'all' } },
  { autoAllowBashIfSandboxed: 'false' },
  { ripgrep: { command: 123 } },
])('sandbox presentation schema rejects malformed known fields: %j', settings => {
  expect(SandboxSettingsSchema().safeParse(settings).success).toBe(false)
})
