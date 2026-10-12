export type StodexCommandHandler = {
    name: string;
    aliases?: readonly string[];
    description?: string;
    argumentHint?: string;
    isHidden?: boolean;
    source?: "command" | "mcp" | "skill" | "workflow";
    run?: (args?: string) => void;
};
type CommandSource = "userSettings" | "projectSettings" | "localSettings" | "flagSettings" | "policySettings" | "builtin" | "mcp" | "plugin" | "bundled";
type CommandBase = {
    name: string;
    aliases?: string[];
    description: string;
    argumentHint?: string;
    isHidden?: boolean;
    loadedFrom?: "commands_DEPRECATED" | "skills" | "plugin" | "managed" | "bundled" | "mcp";
    kind?: "workflow";
    userFacingName?: () => string;
};
type PromptCommand = CommandBase & {
    type: "prompt";
    source: CommandSource;
    progressMessage: string;
    contentLength: number;
    argNames?: string[];
    pluginInfo?: {
        pluginManifest: {
            name: string;
        };
        repository: string;
    };
    getPromptForCommand: (args: string, context: unknown) => Promise<never[]>;
};
type LocalCommand = CommandBase & {
    type: "local";
    supportsNonInteractive: boolean;
    load: () => Promise<{
        call: (...args: unknown[]) => Promise<{
            type: "skip";
        }>;
    }>;
};
type LocalJSXCommand = CommandBase & {
    type: "local-jsx";
    load: () => Promise<{
        call: (...args: unknown[]) => Promise<null>;
    }>;
};
export type StodexCommand = PromptCommand | LocalCommand | LocalJSXCommand;
export {};
