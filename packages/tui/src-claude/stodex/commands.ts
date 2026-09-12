import type { Command } from '../types/command.js'

/** Command registry boundary for copied presentation components. */
export function getSkillToolCommands(_cwd: string): Command[] { return [] }
export function getMcpSkillCommands(_commands: readonly Command[]): readonly Command[] { return [] }
