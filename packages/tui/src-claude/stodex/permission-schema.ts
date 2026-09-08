import { z } from 'zod/v4'

export function PermissionModeSchema() {
  return z.enum([
    'default',
    'acceptEdits',
    'bypassPermissions',
    'plan',
    'dontAsk',
    'auto',
  ])
}
