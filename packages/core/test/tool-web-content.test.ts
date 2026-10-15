import { describe, expect, test } from "bun:test"
import { WebContent } from "../src/tool/web-content"

const chinese = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]) // GB2312: 中文
const page = (head: string) => Buffer.concat([Buffer.from(head), chinese, Buffer.from("</p>")])

describe("web content decoding", () => {
  test("honors transport charset and legacy HTML declarations", () => {
    expect(WebContent.decode(chinese, 'text/plain; CHARSET="gb2312"')).toBe("中文")
    expect(WebContent.decode(page('<meta charset="gbk"><p>'), "text/html")).toContain("<p>中文</p>")
    expect(
      WebContent.decode(page('<meta content="text/html; charset=gb2312" http-equiv="Content-Type"><p>'), "text/html"),
    ).toContain("<p>中文</p>")
  })
  test("BOM wins, transport wins over meta, and invalid labels fall back", () => {
    expect(WebContent.decode(Buffer.from("\ufeff中文"), "text/html;charset=gbk")).toBe("中文")
    expect(WebContent.decode(Buffer.from('<meta charset="gbk">中文'), "text/html;charset=utf-8")).toContain("中文")
    expect(WebContent.decode(page('<meta charset="gb2312"><p>'), "text/html;charset=invalid-charset")).toContain("中文")
    expect(WebContent.decode(Buffer.from('<meta charset="invalid-charset">中文'), "text/html")).toContain("中文")
    expect(WebContent.decode(Buffer.from("\ufeff中文", "utf16le"), "text/plain")).toBe("中文")
    expect(WebContent.decode(Uint8Array.from([0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87]), "text/plain")).toBe("中文")
  })
  test("ignores fake declarations in comments, scripts and non-HTML bodies", () => {
    const html = '<!-- <meta charset="gbk"> --><script>"<meta charset=gbk>"</script><p>中文</p>'
    expect(WebContent.decode(Buffer.from(html), "text/html")).toContain("中文")
    expect(WebContent.decode(Buffer.from('<meta charset="gbk">中文'), "text/plain")).toContain("中文")
  })
})

describe("web content extraction", () => {
  const question = "计算下面的题目，保留题干、条件和答案。".repeat(8)
  test("keeps main text, source links and question images, omits surrounding chrome", () => {
    const html = `<title>数学试卷</title><header>菜单</header><nav>导航</nav><aside>推荐广告</aside>
      <main><h2>题目</h2><p>${question}</p><a href="../paper.pdf">下载原卷</a><img src="/q.png" alt="完整题目">
      <footer>作者与参考文献</footer><div class="related-articles">相关推荐</div></main><footer>站点页脚</footer>`
    const result = WebContent.markdown(html, "https://example.com/exams/page.html")
    expect(result).toContain("# 数学试卷")
    expect(result).toContain(question)
    expect(result).toContain("[下载原卷](https://example.com/paper.pdf)")
    expect(result).toContain("![完整题目](https://example.com/q.png)")
    expect(result).toContain("作者与参考文献")
    for (const unwanted of ["菜单", "导航", "推荐广告", "站点页脚", "相关推荐"]) expect(result).not.toContain(unwanted)
  })
  test("retains image-only articles and legacy article bodies", () => {
    expect(WebContent.markdown('<nav>menu</nav><article><img src="https://example.com/q.png"></article>')).toContain(
      "q.png",
    )
    const result = WebContent.markdown(`<div>site menu</div><div class="content_txt wx_dbclick">${question}</div>`)
    expect(result).toBe(question)
  })
  test("keeps directory links and multiple articles instead of choosing a guessed body", () => {
    const html =
      '<header>menu</header><a href="/grade5">五年级</a><a href="/grade6">六年级</a><article>第一套</article><article>第二套</article>'
    const result = WebContent.markdown(html, "https://example.com")
    expect(result).toContain("[五年级](https://example.com/grade5)")
    expect(result).toContain("[六年级](https://example.com/grade6)")
    expect(result).toContain("第一套")
    expect(result).toContain("第二套")
  })
  test("ignores hidden landmarks without leaking their descendants", () => {
    const html = `<div hidden><main>${question}<img src="secret.png"></main></div><p>可见内容</p>`
    expect(WebContent.markdown(html)).toBe("可见内容")
    expect(WebContent.markdown('<div class="modal"><p>弹窗</p></div><p>正文</p>')).toBe("正文")
    expect(WebContent.markdown(`<main><nav>${question}</nav></main><p>正文在其他区域</p>`)).toBe("正文在其他区域")
  })
  test("preserves disclosure content, code, empty pages and fragments", () => {
    expect(WebContent.markdown("")).toBe("")
    expect(WebContent.markdown("<details><summary>答案</summary><p>42</p></details>")).toContain("42")
    expect(WebContent.markdown("<pre><code>&lt;nav&gt;code&lt;/nav&gt;</code></pre>")).toContain("<nav>code</nav>")
    expect(WebContent.text("<p>Hello <b>world</b></p><script>bad()</script>")).toBe("Hello world")
  })
})
