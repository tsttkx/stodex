import { expect, test } from "bun:test"

test.each([
  ["deepinfra", "DeepInfraPlugin"],
  ["mistral", "MistralPlugin"],
  ["vercel", "VercelPlugin"],
])(
  "imports %s before the bundled registry in a fresh process",
  async (id, name) => {
    const module = new URL(`../../src/plugin/provider/${id}.ts`, import.meta.url).href
    const registry = new URL("../../src/plugin/provider.ts", import.meta.url).href
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `const plugin = (await import(${JSON.stringify(module)}))[${JSON.stringify(name)}];
     const { ProviderPlugins } = await import(${JSON.stringify(registry)});
     if (plugin.id !== ${JSON.stringify(id)} || !ProviderPlugins.includes(plugin)) throw new Error("Missing provider");`,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 25_000 },
    )
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(stderr).toBe("")
    expect(code).toBe(0)
  },
  30_000,
)
