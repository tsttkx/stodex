import { expect, test } from 'bun:test'
import {
  convertEffortValueToLevel,
  EFFORT_LEVELS,
  getEffortLevelDescription,
  parseEffortValue,
  resolvePickerEffortPersistence,
  toPersistableEffort,
} from '../src-claude/utils/effort'
import { SettingsSchema } from '../src-claude/utils/settings/types'

test.each(['low', 'medium', 'high', 'xhigh'] as const)('native settings retain the selected %s effort', effort => {
  expect(EFFORT_LEVELS).toContain(effort)
  expect(parseEffortValue(effort.toUpperCase())).toBe(effort)
  expect(convertEffortValueToLevel(effort)).toBe(effort)
  expect(toPersistableEffort(effort)).toBe(effort)
  expect(SettingsSchema().parse({ effortLevel: effort }).effortLevel).toBe(effort)
  expect(getEffortLevelDescription(effort)).toEqual(expect.any(String))
})

test('effort persistence retains explicit xhigh without turning default selections into overrides', () => {
  expect(resolvePickerEffortPersistence('xhigh', 'xhigh', 'xhigh', false)).toBe('xhigh')
  expect(resolvePickerEffortPersistence('xhigh', 'xhigh', undefined, true)).toBe('xhigh')
  expect(resolvePickerEffortPersistence('xhigh', 'xhigh', undefined, false)).toBeUndefined()
  expect(resolvePickerEffortPersistence('xhigh', 'high', undefined, false)).toBe('xhigh')
})

test.each(['ultracode', 'unknown', '', undefined])('unknown or orchestration-only effort is not persisted: %s', effort => {
  expect(parseEffortValue(effort)).toBeUndefined()
  expect(SettingsSchema().parse({ effortLevel: effort }).effortLevel).toBeUndefined()
})
