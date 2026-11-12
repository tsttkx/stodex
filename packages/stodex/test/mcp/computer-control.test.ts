import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

// Interactive opt-in. Only operate on the uniquely named window created by this test.
test.skipIf(!["win32", "darwin"].includes(process.platform) || process.env.STODEX_TEST_DESKTOP !== "1")(
  "controls a native window through the shipped stdio command",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stodex-desktop-test-"))
    const title = "Stodex fixture " + crypto.randomUUID()
    const win = process.platform === "win32"
    const file = path.join(dir, win ? "fixture.ps1" : "fixture.swift")
    await Bun.write(
      file,
      win
        ? `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = '${title}'
$form.ShowInTaskbar = $false
$field = New-Object Windows.Forms.TextBox
$field.AccessibleName = 'Entry'
$secret = New-Object Windows.Forms.TextBox
$secret.UseSystemPasswordChar = $true
$secret.AccessibleName = 'Secret'
$secret.Top = 35
$save = New-Object Windows.Forms.Button
$save.Text = 'Apply'
$save.Top = 70
$save.Add_Click({$form.Text = '${title} ' + $field.Text})
$form.Controls.AddRange(@($field,$secret,$save))
[Windows.Forms.Application]::Run($form)
`
        : `
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect: NSMakeRect(100,100,260,140),styleMask:[.titled,.closable], backing:.buffered,defer:false)
window.title = "${title}"
let field = NSTextField(frame:NSMakeRect(10,90,200,24))
field.setAccessibilityLabel("Entry")
let secret = NSSecureTextField(frame:NSMakeRect(10,60,200,24))
secret.setAccessibilityLabel("Secret")
class Target: NSObject { @objc func apply(_ sender: Any) { window.title = "${title} " + field.stringValue } }
let target = Target()
let button = NSButton(title:"Apply",target:target,action:#selector(Target.apply(_:)))
button.frame = NSMakeRect(10,10,100,32)
for view in [field,secret,button] { window.contentView!.addSubview(view) }
window.orderFrontRegardless()
app.run()
`,
    )
    const fixture = Bun.spawn(
      win
        ? ["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", file]
        : ["/usr/bin/swift", file],
      { windowsHide: true, stdout: "ignore", stderr: "inherit" },
    )
    const client = new Client({ name: "computer-control-test", version: "1" })
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["run", "--conditions=browser", path.resolve("src/index.ts"), "mcp", "computer-control"],
        }),
      )
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        "capture_window",
        "click_control",
        "inspect_window",
        "list_windows",
        "set_text",
      ])
      async function invoke(name: string, args: Record<string, string> = {}) {
        const result = await client.callTool({ name, arguments: args })
        if (result.isError) throw Error(JSON.stringify(result.content))
        return result.content as { type: string; text?: string; data?: string }[]
      }
      async function find(name: string) {
        const windows: { title: string; window: string }[] = JSON.parse((await invoke("list_windows"))[0]!.text!)
        return windows.find((w) => w.title === name)?.window
      }
      let window: string | undefined
      const deadline = Date.now() + 60_000
      while (!window && Date.now() < deadline) {
        if (fixture.exitCode !== null) throw Error("The test window could not start")
        window = await find(title)
        if (!window) await Bun.sleep(250)
      }
      if (!window) throw Error("The fixture is missing. Verify the host desktop and OS permissions.")
      const { controls }: { controls: { name: string; control: string }[] } = JSON.parse(
        (await invoke("inspect_window", { window }))[0]!.text!,
      )
      expect(controls.some((c) => c.name === "Secret")).toBe(false)
      const field = controls.find((c) => c.name === "Entry")
      const button = controls.find((c) => c.name === "Apply")
      if (!field || !button) throw Error("Expected native controls missing: " + JSON.stringify(controls))
      await invoke("set_text", { window, control: field.control, text: "测试 OK" })
      await invoke("click_control", { window, control: button.control })
      expect(await find(title + " 测试 OK")).toBe(window)
      const png = (await invoke("capture_window", { window }))[0]!
      expect(png.type).toBe("image")
      expect(Buffer.from(png.data!, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
      expect(
        (await client.callTool({ name: "click_control", arguments: { window, control: "0.99999999" } })).isError,
      ).toBe(true)
    } finally {
      await client.close()
      fixture.kill()
      await fixture.exited
      await rm(dir, { recursive: true, force: true })
    }
  },
  135_000,
)
