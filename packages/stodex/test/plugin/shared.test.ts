import { describe, expect, test } from "bun:test"
import { isDeprecatedPlugin, parsePluginSpecifier } from "../../src/plugin/shared"

describe("isDeprecatedPlugin", () => {
  test("only retires the actual npm packages, including aliases", () => {
    for (const spec of [
      "opencode-copilot-auth",
      "opencode-openai-codex-auth@1.0.0",
      "alias@npm:opencode-copilot-auth@latest",
    ]) {
      expect(isDeprecatedPlugin(spec)).toBe(true)
    }
    for (const spec of [
      "custom-opencode-copilot-auth",
      "@acme/opencode-copilot-auth",
      "file:///tmp/opencode-copilot-auth/plugin.ts",
      "./opencode-copilot-auth/plugin.ts",
    ]) {
      expect(isDeprecatedPlugin(spec)).toBe(false)
    }
  })
})

describe("parsePluginSpecifier", () => {
  test("parses standard npm package without version", () => {
    expect(parsePluginSpecifier("acme")).toEqual({
      pkg: "acme",
      version: "latest",
    })
  })

  test("parses standard npm package with version", () => {
    expect(parsePluginSpecifier("acme@1.0.0")).toEqual({
      pkg: "acme",
      version: "1.0.0",
    })
  })

  test("parses scoped npm package without version", () => {
    expect(parsePluginSpecifier("@stodex/acme")).toEqual({
      pkg: "@stodex/acme",
      version: "latest",
    })
  })

  test("parses scoped npm package with version", () => {
    expect(parsePluginSpecifier("@stodex/acme@1.0.0")).toEqual({
      pkg: "@stodex/acme",
      version: "1.0.0",
    })
  })

  test("parses package with git+https url", () => {
    expect(parsePluginSpecifier("acme@git+https://github.com/opencode/acme.git")).toEqual({
      pkg: "acme",
      version: "git+https://github.com/opencode/acme.git",
    })
  })

  test("parses scoped package with git+https url", () => {
    expect(parsePluginSpecifier("@stodex/acme@git+https://github.com/opencode/acme.git")).toEqual({
      pkg: "@stodex/acme",
      version: "git+https://github.com/opencode/acme.git",
    })
  })

  test("parses package with git+ssh url containing another @", () => {
    expect(parsePluginSpecifier("acme@git+ssh://git@github.com/stodex/acme.git")).toEqual({
      pkg: "acme",
      version: "git+ssh://git@github.com/stodex/acme.git",
    })
  })

  test("parses scoped package with git+ssh url containing another @", () => {
    expect(parsePluginSpecifier("@stodex/acme@git+ssh://git@github.com/stodex/acme.git")).toEqual({
      pkg: "@stodex/acme",
      version: "git+ssh://git@github.com/stodex/acme.git",
    })
  })

  test("parses unaliased git+ssh url", () => {
    expect(parsePluginSpecifier("git+ssh://git@github.com/stodex/acme.git")).toEqual({
      pkg: "git+ssh://git@github.com/stodex/acme.git",
      version: "",
    })
  })

  test("parses npm alias using the alias name", () => {
    expect(parsePluginSpecifier("acme@npm:@stodex/acme@1.0.0")).toEqual({
      pkg: "acme",
      version: "npm:@stodex/acme@1.0.0",
    })
  })

  test("parses bare npm protocol specifier using the target package", () => {
    expect(parsePluginSpecifier("npm:@stodex/acme@1.0.0")).toEqual({
      pkg: "@stodex/acme",
      version: "1.0.0",
    })
  })

  test("parses unversioned npm protocol specifier", () => {
    expect(parsePluginSpecifier("npm:@stodex/acme")).toEqual({
      pkg: "@stodex/acme",
      version: "latest",
    })
  })
})
