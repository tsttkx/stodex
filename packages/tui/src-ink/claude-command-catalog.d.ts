import type { StodexCommand, StodexCommandHandler } from "./command";
export declare const CLAUDE_COMMANDS: StodexCommand[];
export declare function createClaudeCommandCatalog(handlers: StodexCommandHandler[]): StodexCommand[];
