import type { Command } from '../types/command.js'

/**
 * Command boundary for Claude features that depend on Anthropic-hosted
 * services (account, remote, mobile, marketplace, or billing). They remain
 * represented in the copied registry so its shape stays compatible, but are
 * permanently disabled in Stodex and never load a service module.
 */
export function unsupportedCommand(name: string): Command {
  return {
    type: 'local',
    name,
    description: `${name} is unavailable in Stodex`,
    supportsNonInteractive: false,
    isHidden: true,
    isEnabled: () => false,
    load: async () => ({
      call: async () => ({ type: 'skip' as const }),
    }),
  }
}

export function unsupportedPromptCommand(name: string): Command {
  return {
    type: 'prompt',
    name,
    description: `${name} is unavailable in Stodex`,
    progressMessage: '',
    contentLength: 0,
    source: 'builtin',
    isHidden: true,
    isEnabled: () => false,
    getPromptForCommand: async () => [],
  }
}
