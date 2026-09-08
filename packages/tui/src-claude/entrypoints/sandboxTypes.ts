import { z } from 'zod/v4'

/**
 * Claude's presentation code imports the settings schema for type guards.
 * Stodex does not ship Claude's sandbox service, so keep only the data
 * boundary required by the copied UI.  No process, filesystem, or network
 * behavior is exposed here.
 */
export const SandboxSettingsSchema = () =>
  z
    .object({
      enabled: z.boolean().optional(),
      type: z.string().optional(),
    })
    .passthrough()

export type SandboxSettings = z.infer<ReturnType<typeof SandboxSettingsSchema>>
