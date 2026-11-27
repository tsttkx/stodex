<!--
  Built-in skill. Name and description are registered in code at
  packages/core/src/plugin/skill.ts
  and CUSTOMIZE_STODEX_SKILL_DESCRIPTION). The body below becomes the
  skill's content.
-->

# Customizing Stodex

When the user asks in chat to create a personal Stodex plugin, call `publish_plugin` with the finished content. It puts the result in Marketplace → Personal. A skill carries instructions, a prompt is a slash command template accepting `$ARGUMENTS`, and an agent is a delegatable subagent. Use the same stable plugin ID and display metadata to add new resources in a later chat. The installed resource name is `plugin-id:resource-name`. For a code plugin, write the working package in the project and publish its directory with `source`. Report publication after the tool succeeds. Installation is a separate action.

Stodex validates its own config strictly and refuses to start when a field
is wrong. The shapes below cover the common surface area, but they are a
**summary, not the source of truth**.

## Full schema reference

The authoritative definitions for this checkout are `Config.Info` in
`packages/core/src/config.ts`, the compatibility input in
`packages/core/src/v1/config/config.ts`, and their imported configuration modules.
Read the loader and migration in those modules when checking accepted file
formats. Use definitions matching the installed Stodex version when confirming
field types, enums, defaults, and descriptions.

If a field is not documented here, read the matching definition before writing
config. Stodex hard-fails on invalid config, so a wrong shape can prevent startup.
`stodex debug config` shows the resolved configuration; it is not a schema listing.

`$schema` is optional. Preserve a user's custom schema, but do not insert an
upstream schema or invent a Stodex schema URL. No published Stodex schema endpoint
is configured in this checkout.

## Applying changes

Config is loaded once when Stodex starts and is not hot-reloaded. After
saving changes to `stodex.json`, an agent file, a skill, a plugin, or any
other config-time file, **tell the user to quit and restart Stodex** for
the changes to take effect. The running session will keep using the
already-loaded config until then.

## Where files live

| Scope                         | Path                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Project config                | `./stodex.json`, `./stodex.jsonc`, or `.stodex/stodex.json` (Stodex walks up from the cwd to the worktree root) |
| Global config                 | `~/.config/stodex/stodex.json` (NOT `~/.stodex/`)                                                                   |
| Project agents                | `.stodex/agent/<name>.md` or `.stodex/agents/<name>.md`                                                               |
| Global agents                 | `~/.config/stodex/agent(s)/<name>.md`                                                                                   |
| Project commands              | `.stodex/command/<name>.md` or `.stodex/commands/<name>.md`                                                           |
| Global commands               | `~/.config/stodex/command(s)/<name>.md`                                                                                 |
| Project skills                | `.stodex/skill(s)/<name>/SKILL.md`                                                                                      |
| Global skills                 | `~/.config/stodex/skill(s)/<name>/SKILL.md`                                                                             |
| External skills (auto-loaded) | `~/.config/stodex/skills/<name>/SKILL.md`, `~/.agents/skills/<name>/SKILL.md`                                              |

Configs from each scope are deep-merged. Project overrides global. Unknown
top-level keys in `stodex.json` are rejected with `ConfigInvalidError`.

## stodex.json

Every field is optional.

```json
{
  "username": "string",
  "model": "provider/model-id",
  "small_model": "provider/model-id",
  "default_agent": "agent-name",
  "shell": "/bin/zsh",
  "logLevel": "DEBUG" | "INFO" | "WARN" | "ERROR",
  "share": "manual" | "auto" | "disabled",
  "autoupdate": true | false | "notify",
  "snapshot": true,
  "instructions": ["STODEX.md", "docs/style.md"],

  "skills": {
    "paths": [".stodex/skills", "/abs/path/to/skills"],
    "urls": ["https://example.com/.well-known/skills/"]
  },

  "references": {
    "docs": {
      "path": "../docs",
      "description": "Use for product behavior and documentation conventions"
    },
    "sdk": {
      "repository": "owner/sdk",
      "branch": "main",
      "description": "Use for SDK implementation details",
      "hidden": true
    }
  },

  "agent": {
    "my-agent": {
      "model": "anthropic/claude-sonnet-4-6",
      "mode": "subagent",
      "description": "...",
      "permission": { "edit": "deny" }
    }
  },

  "command": {
    "deploy": { "description": "...", "template": "..." }
  },

  "provider": {
    "relay": {
      "name": "Relay",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://relay.example.com/v1",
        "apiKey": "{env:RELAY_API_KEY}"
      },
      "models": {
        "model-id": { "name": "Model name" }
      }
    }
  },
  "disabled_providers": ["old-relay"],
  "enabled_providers": ["relay"],

  "mcp": {
    "playwright": {
      "type": "local",
      "command": ["npx", "-y", "@playwright/mcp"],
      "enabled": true,
      "env": {}
    },
    "remote-thing": {
      "type": "remote",
      "url": "https://...",
      "headers": { "Authorization": "Bearer ..." }
    }
  },

  "plugin": [
    "stodex-gemini-auth",
    "stodex-foo@1.2.3",
    "./local-plugin.ts",
    ["stodex-bar", { "option": "value" }]
  ],

  "permission": {
    "edit": "deny",
    "bash": { "git *": "allow", "*": "ask" }
  },

  "formatter": false,
  "lsp": false,

  "experimental": {
    "primary_tools": ["edit"],
    "mcp_timeout": 30000
  },

  "tool_output": { "max_lines": 200, "max_bytes": 8192 },

  "compaction": { "auto": true, "tail_turns": 15 }
}
```

Shape notes worth being explicit about:

- `model` always carries a provider prefix: `"anthropic/claude-sonnet-4-6"`.
- `skills` is an object with `paths` and/or `urls`, not an array.
- `references` is an object keyed by alias. Each value is a local path, Git repository, or string shorthand.
- `agent` is an object keyed by agent name, not an array.
- `command` is an object keyed by command name, not an array.
- `plugin` is an array of strings or `[name, options]` tuples, not an object.
- `mcp[name].command` is an array of strings, never a single string. `type` is required.
- `permission` is either a string action or an object keyed by tool name.

## Model APIs

Each entry under `models` configures one concrete model API and is immediately
available, even without a catalog match. Stodex discovers metadata from the
configured endpoint's model list in the background and also uses its online
`models.dev` catalog. Capability precedence is explicit configuration, exact
endpoint metadata, exact catalog identity (including endpoint-declared canonical
aliases and explicitly known aliases), then documented model-family controls.
For `catalogProvider: "deepseek"`, the known names `deepseek-v4.1-flash` and
`deepseek-v4.1-flash-1017` can use `deepseek-flash` catalog metadata without
changing the configured request name. Provider names alone never establish
capabilities. Discovery fetches the full paginated list for matching
but only configured models enter the picker. Requests use the configured `model`
verbatim after trimming surrounding whitespace, including its original case,
slashes, and suffixes. Catalog API IDs
and effort-based model routing do not replace that configured request name.

Stodex Zen remains available as the single built-in service exception so its
free model quota continues to work. Stodex does not restore `/connect`, the
Provider CLI, or their authentication UI.

```jsonc
{
  "model": "codemao/gpt-5.6-sol",
  "models": [
    {
      "providerName": "CodeMao",
      "catalogProvider": "openai",
      "model": "gpt-5.6-sol",
      "apiFormat": "openai_chat",
      "baseUrl": "https://codemao.example/v1",
      "apiKey": "{env:CODEMAO_API_KEY}",
      "effort": ["low", "medium", "high", "xhigh", "max"]
    },
    {
      "providerName": "RightCode",
      "catalogProvider": "openai",
      "model": "gpt-5.6-sol",
      "apiFormat": "openai_responses",
      "baseUrl": "https://rightcode.example/v1",
      "apiKey": "{env:RIGHTCODE_API_KEY}"
    }
  ]
}
```

`providerName` and `model` form the Ally-style local identity. Matching is
case-insensitive for duplicate detection, and a later duplicate replaces the
earlier entry. CodeMao and RightCode remain separate local model APIs even when
they reference the same catalog model, so their URLs and keys cannot mix.

`apiFormat` is required and accepts `openai_chat`, `openai_responses`, or
`anthropic_messages`. It selects the protocol adapter explicitly; Stodex does
not infer a protocol from the URL or catalog provider.

`effort` accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and
`max`, case-insensitively. Display spellings such as `Low`, `High`, and `Max`
are normalized to API values in memory without rewriting the configuration file
or the configured model name. When present, it declares the available controls in the configured order
and takes precedence over discovered/catalog levels; an empty array disables
the controls. Invalid configuration values are rejected. When omitted, Stodex
uses endpoint/catalog levels, or verified family controls such as DeepSeek V4's
`low`, `high`, and `max`. Family rules do not supply pricing or token limits.
An endpoint's effort list does not imply a `none` toggle. Unknown capabilities
are displayed separately from explicitly unsupported effort. Background refresh
does not change the selected model or effort; an unavailable selection produces
an explicit error until the user chooses another supported value.
Explicit controls are sent using the selected protocol without lowering the
requested effort. A protocol that cannot represent an effort reports an error.
Anthropic effort controls alone do not imply adaptive thinking or a token budget.

`defaultEffort` selects the default without reordering the available controls and
accepts the same case-insensitive values. It must belong to the effective supported
list; an explicitly configured `effort` list is checked when loading the config.
Omitting `defaultEffort` preserves the first configured `effort` entry as the default,
then the endpoint/catalog default when no list is configured. An existing session
or agent effort selection takes precedence over the default.

Discovery is cached for five minutes by normalized API URL, protocol, and a
credential digest, with concurrent requests sharing one refresh. Network failure
retains the last successful metadata and uses a short retry backoff. Discovery
has a bounded timeout and pagination, never follows redirects or cross-origin
pagination, and stores no API keys in the metadata cache.

Use `{env:NAME}` or `{file:path}` for API keys. Plain-text keys are accepted but
should not be committed to a project config. Without a catalog match, Stodex
initially registers the configured endpoint with text input/output and tool
calls enabled. Its local context budget is `contextWindow` or 65,536 tokens;
its output budget is 4,096 tokens, capped by the context budget. Endpoint
discovery can subsequently replace these defaults. These defaults are client
budgets, not verified provider limits. V2 pricing remains unknown until
explicitly configured or supplied by an exact catalog match. Existing
`autoCompactTokens` validation still applies.

Context capacity records its origin in `contextInfo.source`: `config` for an
explicit context limit, `endpoint` for discovered context metadata, `catalog`
for a catalog match, and `fallback` for the local operating budget. The footer
labels fallback usage as `local budget`, and `/context` states that the model's
context limit is unknown. Other sources are shown in `/context` directly.
Ordinary `/context` uses the currently selected model's limits for its budget;
an older request snapshot still supplies request composition and usage evidence,
but does not override current model limits. Snapshot limits are used only when
current model metadata is unavailable.

## Skills

Stodex's skill loader scans for `**/SKILL.md` inside skill directories. The
file is named `SKILL.md` exactly, and lives in its own folder named after the
skill:

```
.stodex/skills/my-skill/SKILL.md
```

Frontmatter:

```markdown
---
name: my-skill
description: One sentence covering what this skill does AND when to trigger it. Front-load the literal keywords or filenames the user is likely to say.
---

# My Skill

(skill body in markdown: instructions, examples, references)
```

- `name` is required, lowercase hyphen-separated, up to 64 chars, and matches the folder name.
- `description` is effectively required: skills without one are filtered out and never surfaced to the model. Cover both _what_ the skill does and _when_ to use it. Write in third person ("Use when...", not "I help with..."). Front-load concrete trigger keywords and filenames; gate with "Use ONLY when..." if the skill should stay quiet on adjacent topics.
- Optional: `license`, `compatibility`, `metadata` (string-string map).

Register skills from non-default locations via `skills.paths` (scanned
recursively for `**/SKILL.md`) and `skills.urls` (each URL serves a list of
skills).

## References

References make local directories and Git repositories outside the active
project available as supporting context. Configure them under `references`,
keyed by the alias used in `@` autocomplete:

```json
{
  "references": {
    "docs": {
      "path": "../product-docs",
      "description": "Use for product behavior and terminology"
    },
    "effect": {
      "repository": "Effect-TS/effect",
      "branch": "main",
      "description": "Use for Effect implementation details"
    }
  }
}
```

Local `path` values may be relative to the declaring config, absolute, or use
`~/`. Git `repository` values accept Git URLs, host/path references, and GitHub
`owner/repo` shorthand; `branch` is optional. Both forms support optional
`description` and `hidden` fields.

- Only references with a `description` are advertised to agents in system context.
- `hidden: true` removes a reference from TUI `@` autocomplete only. It remains available to agents and by direct path.
- Reference directories are automatically allowed through the external-directory boundary; normal read/edit/tool permissions still apply.
- String shorthand is supported: use `"docs": "../docs"` for local paths or `"effect": "Effect-TS/effect"` for Git repositories.

## Agents

Two ways to define an agent. Use the file form for anything non-trivial.

### Inline (in `stodex.json`)

```json
{
  "agent": {
    "my-reviewer": {
      "description": "Reviews PRs for style violations.",
      "mode": "subagent",
      "model": "anthropic/claude-sonnet-4-6",
      "permission": { "edit": "deny", "bash": "ask" },
      "prompt": "You are a strict PR reviewer..."
    }
  }
}
```

### File

```
.stodex/agent/my-reviewer.md      OR     .stodex/agents/my-reviewer.md
```

```markdown
---
description: Reviews PRs for style violations.
mode: subagent
model: anthropic/claude-sonnet-4-6
permission:
  edit: deny
  bash: ask
---

You are a strict PR reviewer. Focus on...
```

The file body becomes the agent's `prompt`. Do not also put `prompt:` in the
frontmatter.

`mode` is one of `"primary"`, `"subagent"`, `"all"`.

Allowed top-level frontmatter fields: `name, model, variant, description, mode,
hidden, color, steps, options, permission, disable, temperature, top_p`. Any
unknown field is silently routed into `options`.

To disable a built-in agent: `agent: { build: { disable: true } }`, or in a
file, `disable: true` in frontmatter.

`default_agent` must point to a non-hidden, primary-mode agent.

### Built-in agents

Stodex ships with `build`, `plan`, `general`, `explore`. Hidden internal agents:
`compaction`, `title`, `summary`. To override a built-in's fields, define the
same key in `agent: { <name>: { ... } }`.

## Commands

Stodex's command loader scans for `**/*.md` inside command directories. The
file is named after the command, and lives directly inside the `command` folder:

```
.stodex/command/deploy.md
```

Frontmatter:

```markdown
---
description: One sentence describing what the command does.
agent: build
model: anthropic/claude-sonnet-4-6
---

(command body in markdown: the prompt Stodex runs, with $ARGUMENTS for the user's input)
```

- `template` is the command body — everything below the frontmatter — and is required: it is the prompt Stodex runs when the command is invoked. Do not also put a `template:` key in the frontmatter.
- `$ARGUMENTS` is replaced with everything the user typed after the command; `$1`, `$2`, … pull individual positional arguments.
- Optional: `description`, `agent`, `model`, `variant`, `subtask`.

## Plugins

`plugin:` is an array. Each entry is one of:

```json
"plugin": [
  "stodex-gemini-auth",            // npm spec, latest
  "stodex-foo@1.2.3",              // npm spec, pinned
  "./local-plugin.ts",               // file path, relative to the declaring config
  "file:///abs/path/plugin.js",      // file URL
  ["stodex-bar", { "key": "val" }] // tuple form with options
]
```

Auto-discovered plugins (no config entry needed): any `*.ts` or `*.js` file in
`.stodex/plugin/` or `.stodex/plugins/`.

A plugin module exports `default` (or any named export) of type
`Plugin = (input: PluginInput, options?) => Promise<Hooks>`. The export is a
function, not a plain object literal, and the function returns an object
(return `{}` if there is nothing to register).

```ts
import type { Plugin } from "@stodex-ai/plugin"

export default (async ({ client, project, directory, $ }) => {
  return {
    config: (cfg) => {
      // cfg is the live merged config; mutate fields here.
    },
    "tool.execute.before": async (input, output) => {
      // mutate output.args before the tool runs
    },
  }
}) satisfies Plugin
```

Hook surface (mutate `output` in place; return `void`):

- `event(input)`: every bus event
- `config(cfg)`: once on init with the merged config
- `chat.message`, `chat.params`, `chat.headers`
- `tool.execute.before`, `tool.execute.after`
- `tool.definition`
- `command.execute.before`
- `shell.env`
- `permission.ask`
- `experimental.chat.messages.transform`, `experimental.chat.system.transform`,
  `experimental.session.compacting`, `experimental.compaction.autocontinue`,
  `experimental.text.complete`

Special object-shaped (not callbacks): `tool: { my_tool: { ... } }`,
`auth: { ... }`, `provider: { ... }`.

## MCP servers

`mcp:` is an object keyed by server name. Each server is discriminated by
`type`:

```json
{
  "mcp": {
    "playwright": {
      "type": "local",
      "command": ["npx", "-y", "@playwright/mcp"],
      "enabled": true,
      "env": { "BROWSER": "chromium" }
    },
    "github": {
      "type": "remote",
      "url": "https://...",
      "enabled": true,
      "headers": { "Authorization": "Bearer {env:GITHUB_TOKEN}" }
    },
    "old-server": { "enabled": false }
  }
}
```

`command` is an array of strings. `type` is required. Use `enabled: false` to
disable a server inherited from a parent config. String values such as header
tokens support `{env:VAR}` interpolation (and `{file:path}`); the shell-style
`${VAR}` is not substituted.

## Permissions

```json
"permission": {
  "edit": "deny",
  "bash": { "git *": "allow", "rm *": "deny", "*": "ask" },
  "external_directory": { "~/secrets/**": "deny", "*": "allow" }
}
```

Actions: `"allow"`, `"ask"`, `"deny"`.

Per-tool value forms: `"allow"` shorthand (treated as `{"*": "allow"}`), or an
object `{ pattern: action }`. Within an object, **insertion order matters**.
Stodex evaluates the LAST matching rule, so put broad rules first and narrow
rules last.

`permission: "allow"` (a string at the top level) is shorthand for "allow
everything" and is rarely what the user wants.

Known permission keys: `read, edit, glob, grep, list, bash, task,
external_directory, todowrite, question, webfetch, websearch, lsp, doom_loop,
skill`. Some of these (`todowrite,
question, webfetch, websearch, doom_loop`) only accept a flat
action, not a per-pattern object.

`external_directory` patterns are filesystem paths (use `~/`, absolute paths,
or globs like `~/projects/**`).

Per-agent `permission:` overrides top-level `permission:`. Plan Mode lives on
the `plan` agent's permission ruleset (`edit: deny *`).

## Escape hatches

When a user's config is broken and Stodex won't start, these env vars help:

- `STODEX_DISABLE_PROJECT_CONFIG=1`: skip the project's local `stodex.json`
  and start from globals only. Run from the project directory, Stodex loads,
  the user edits the broken file, then they restart without the flag.
- `STODEX_CONFIG=/path/to/file.json`: load an additional explicit config.
- `STODEX_CONFIG_CONTENT='{}'`:
  inject inline JSON as a final local-scope merge.
- `STODEX_DISABLE_DEFAULT_PLUGINS=1`: skip default plugins.
- `STODEX_PURE=1`: skip external plugins entirely.
- `STODEX_DISABLE_EXTERNAL_SKILLS=1`,
  `STODEX_DISABLE_CLAUDE_CODE_SKILLS=1`: skip the external skill scans under
  `~/.config/stodex/` and `~/.agents/`.

## When proposing edits

- Validate against the matching Stodex config definition before writing. If a
  field's shape is unclear or not covered here, read its definition rather than
  guessing or using an upstream product's schema.
- Preserve `$schema` and any existing fields the user did not ask to change.
- For agent, command, skill, and plugin definitions, prefer creating new files
  in the correct location over inlining everything in `stodex.json`.
- If the user's existing config is malformed, point them at the env-var escape
  hatches above so they can edit from inside Stodex without breaking their
  session.
- After saving any config change, remind the user to quit and restart Stodex
  — running sessions keep using the already-loaded config.
