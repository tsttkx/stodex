import { describe, expect, test } from "bun:test"
import {
  createTextFragment,
  getCursorPosition,
  getNodeLength,
  getTextLength,
  setCursorPosition,
  visitEditorDOM,
} from "./editor-dom"

describe("prompt-input editor dom", () => {
  test("parses the captured Chromium insertText DOM to the original prompt bytes", () => {
    const editor = document.createElement("div")
    editor.innerHTML =
      '请保留中文🙂🧪与空段。<div><br></div><div><br></div><div>## 示例</div><div>```ts</div><div>const path = "C:\\\\demo folder\\\\file.ts"</div><div><br></div><div>  const values = [1, 2]  </div><div>console.log("中文🙂🧪", values)</div><div>```</div><div><br></div><div><br></div><div>结束；只检查发送内容，不执行任务。</div>'
    const text: string[] = []
    visitEditorDOM(editor, {
      text: (value) => text.push(value),
      pill: () => {
        throw new Error("Unexpected pill")
      },
    })
    expect(text.join("")).toBe(
      '请保留中文🙂🧪与空段。\n\n\n## 示例\n```ts\nconst path = "C:\\\\demo folder\\\\file.ts"\n\n  const values = [1, 2]  \nconsole.log("中文🙂🧪", values)\n```\n\n\n结束；只检查发送内容，不执行任务。',
    )
    expect(getTextLength(editor)).toBe(text.join("").length)
    document.body.appendChild(editor)
    try {
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(false)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      expect(getCursorPosition(editor)).toBe(text.join("").length)
    } finally {
      editor.remove()
    }
  })

  test.each([
    ["a<div><br></div><div><br></div><div>b</div>", "a\n\n\nb"],
    ["<div>a</div><div><br></div><div>b</div>", "a\n\nb"],
    ["<p>a</p><p><br></p><p>b</p>", "a\n\nb"],
    ["a<div>b</div>", "a\nb"],
    ["<div><br></div><div>a</div><div><br></div><div><br></div>", "\na\n\n"],
    ["a<br><br><br>b<br><br>", "a\n\n\nb\n\n"],
    ["<div>a<br><br>b</div>", "a\n\nb"],
    ["<div><br></div>", ""],
  ])("reads browser block boundaries without counting placeholder breaks twice: %s", (html, expected) => {
    const editor = document.createElement("div")
    editor.innerHTML = html
    const text: string[] = []
    visitEditorDOM(editor, {
      text: (value) => text.push(value),
      pill: () => {
        throw new Error("Unexpected pill")
      },
    })
    expect(text.join("")).toBe(expected)
  })

  test("preserves ordered file/resource and agent pills and surrounding line boundaries", () => {
    const editor = document.createElement("div")
    editor.innerHTML =
      'intro<div><span data-type="file" data-path="README.md">@README.md</span> then <span data-type="agent" data-name="explore">@explore</span></div><div><br></div><div>end</div>'
    const items: Array<string | HTMLElement> = []
    visitEditorDOM(editor, { text: (value) => items.push(value), pill: (element) => items.push(element) })
    expect(items.map((item) => (typeof item === "string" ? item : item.textContent)).join("")).toBe(
      "intro\n@README.md then @explore\n\nend",
    )
    const pills = items.filter((item): item is HTMLElement => typeof item !== "string")
    expect(pills).toEqual(Array.from(editor.querySelectorAll("span")))
    expect(pills[0]?.dataset.path).toBe("README.md")
    expect(pills[1]?.dataset.name).toBe("explore")
  })

  test("command tokens preserve the submitted text and keep the caret outside their controls", () => {
    const editor = document.createElement("div")
    editor.innerHTML =
      '<span data-type="command" contenteditable="false"><svg></svg><span>/expert-manager</span><button aria-label="Remove"><svg></svg></button></span> 中文参数'
    document.body.appendChild(editor)
    try {
      const text: string[] = []
      visitEditorDOM(editor, {
        text: (value) => text.push(value),
        pill: () => {
          throw new Error("Commands should remain text in the prompt")
        },
      })
      expect(text.join("")).toBe("/expert-manager 中文参数")
      expect(getTextLength(editor)).toBe("/expert-manager 中文参数".length)
      setCursorPosition(editor, 3)
      expect(window.getSelection()?.anchorNode).toBe(editor)
      expect(window.getSelection()?.anchorOffset).toBe(1)
    } finally {
      editor.remove()
    }
  })

  test("round-trips multiline Unicode, indentation, fences, and trailing newlines without normalization", () => {
    const content = "中文🙂🧪\n\n\n```ts\n  const values = [1, 2]  \n\n```\n\n"
    const editor = document.createElement("div")
    editor.appendChild(createTextFragment(content))
    const text: string[] = []
    visitEditorDOM(editor, {
      text: (value) => text.push(value),
      pill: () => {
        throw new Error("Unexpected pill")
      },
    })
    expect(text.join("")).toBe(content)
  })

  test("createTextFragment preserves newlines with consecutive br nodes", () => {
    const fragment = createTextFragment("foo\n\nbar")
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(4)
    expect(container.childNodes[0]?.textContent).toBe("foo")
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
    expect((container.childNodes[2] as HTMLElement).tagName).toBe("BR")
    expect(container.childNodes[3]?.textContent).toBe("bar")
  })

  test("createTextFragment keeps trailing newline as terminal break", () => {
    const fragment = createTextFragment("foo\n")
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(2)
    expect(container.childNodes[0]?.textContent).toBe("foo")
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
  })

  test("createTextFragment avoids break-node explosion for large multiline content", () => {
    const content = Array.from({ length: 220 }, () => "line").join("\n")
    const fragment = createTextFragment(content)
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(1)
    expect(container.childNodes[0]?.nodeType).toBe(Node.TEXT_NODE)
    expect(container.textContent).toBe(content)
  })

  test("createTextFragment keeps terminal break in large multiline fallback", () => {
    const content = `${Array.from({ length: 220 }, () => "line").join("\n")}\n`
    const fragment = createTextFragment(content)
    const container = document.createElement("div")
    container.appendChild(fragment)

    expect(container.childNodes.length).toBe(2)
    expect(container.childNodes[0]?.textContent).toBe(content.slice(0, -1))
    expect((container.childNodes[1] as HTMLElement).tagName).toBe("BR")
  })

  test("length helpers treat breaks as one char and ignore zero-width chars", () => {
    const container = document.createElement("div")
    container.appendChild(document.createTextNode("ab\u200B"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("cd"))

    expect(getNodeLength(container.childNodes[0]!)).toBe(2)
    expect(getNodeLength(container.childNodes[1]!)).toBe(1)
    expect(getTextLength(container)).toBe(5)
  })

  test("setCursorPosition and getCursorPosition round-trip with pills and breaks", () => {
    const container = document.createElement("div")
    const pill = document.createElement("span")
    pill.dataset.type = "file"
    pill.textContent = "@file"
    container.appendChild(document.createTextNode("ab"))
    container.appendChild(pill)
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("cd"))
    document.body.appendChild(container)

    setCursorPosition(container, 2)
    expect(getCursorPosition(container)).toBe(2)

    setCursorPosition(container, 7)
    expect(getCursorPosition(container)).toBe(7)

    setCursorPosition(container, 8)
    expect(getCursorPosition(container)).toBe(8)

    container.remove()
  })

  test("setCursorPosition and getCursorPosition round-trip across blank lines", () => {
    const container = document.createElement("div")
    container.appendChild(document.createTextNode("a"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createElement("br"))
    container.appendChild(document.createTextNode("b"))
    document.body.appendChild(container)

    setCursorPosition(container, 2)
    expect(getCursorPosition(container)).toBe(2)

    setCursorPosition(container, 3)
    expect(getCursorPosition(container)).toBe(3)

    container.remove()
  })
})
