import { getSlideAt, getSlideCount, getSlideSize, type PresentationData } from "@office-kit/pptx"
import { renderSlideToSvg } from "@office-kit/pptx-preview"

export async function renderPresentationPdf(deck: PresentationData, title: string, signal: AbortSignal) {
  const { PDFDocument } = await import("pdf-lib")
  const size = getSlideSize(deck)
  const count = getSlideCount(deck)
  if (!count || !size || size.width <= 0 || size.height <= 0) throw new Error("The presentation has no valid slides")
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  const pointsPerEmu = 72 / 914400
  const pageSize: [number, number] = [size.width * pointsPerEmu, size.height * pointsPerEmu]
  const density = 2560 / Math.max(size.width, size.height)
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(size.width * density))
  canvas.height = Math.max(1, Math.round(size.height * density))
  const context = canvas.getContext("2d", { alpha: false })
  if (!context) throw new Error("The slide renderer is unavailable")

  for (let index = 0; index < count; index++) {
    signal.throwIfAborted()
    const slide = getSlideAt(deck, index)
    if (!slide) throw new Error(`Slide ${index + 1} could not be read`)
    const svg = renderSlideToSvg(deck, slide, { textLayout: "svg" })
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      signal.throwIfAborted()
      context.fillStyle = "#ffffff"
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const png = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error(`Slide ${index + 1} could not be rendered`)), "image/png"),
      )
      const embed = await pdf.embedPng(await png.arrayBuffer())
      pdf.addPage(pageSize).drawImage(embed, { x: 0, y: 0, width: pageSize[0], height: pageSize[1] })
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  signal.throwIfAborted()
  return new Blob([new Uint8Array(await pdf.save())], { type: "application/pdf" })
}
