// The trusted URL-backed host stays inspectable. Only the inner srcdoc frame
// runs file content; its opaque sandbox cannot access the app or host storage.
const render = (event) => {
  if (event.source !== parent || event.data?.type !== "stodex-html-render" || typeof event.data.html !== "string")
    return
  window.removeEventListener("message", render)
  const frame = document.createElement("iframe")
  frame.setAttribute("sandbox", "allow-scripts")
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.title = "HTML preview document"
  frame.style.cssText = "display:block;width:100%;height:100vh;border:0"
  frame.srcdoc = event.data.html
  frame.addEventListener("load", () => parent.postMessage({ type: "stodex-html-rendered" }, "*"), { once: true })
  document.body.replaceChildren(frame)
}
window.addEventListener("message", render)
parent.postMessage({ type: "stodex-html-ready" }, "*")
