import type { PermissionRule } from '../utils/permissions/PermissionRule.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'

export type PermissionBoundary = {
  persistUpdate: (update: PermissionUpdate) => boolean
  deleteRule: (rule: PermissionRule) => boolean
}

let current: PermissionBoundary | undefined

export function installPermissionBoundary(value: PermissionBoundary) {
  current = value
  return () => {
    if (current === value) current = undefined
  }
}

export function getPermissionBoundary() {
  return current
}
