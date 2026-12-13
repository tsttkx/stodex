import {
  _internalPackageOf,
  getOrphanMediaPartNames,
  getSlideMediaPartNames,
  getSlidePartName,
  getSlideXmlString,
  removeShape,
  removeSlide,
  type PresentationData,
  type SlideData,
  type SlideShapeData,
} from "@office-kit/pptx"

export function removeLibrarySlideContent(deck: PresentationData, page: SlideData, target: SlideShapeData | "slide") {
  const pkg = _internalPackageOf(deck)
  const media = new Set(getSlideMediaPartNames(page))
  if (target === "slide") removeSlide(deck, page)
  else {
    const part = pkg.parts.find((item) => item.name === getSlidePartName(page))
    const rels = part && pkg.getRels(part.name)
    const before = media.size && relationships(page)
    removeShape(target)
    if (!part || !rels || !before) return
    const after = relationships(page)
    if (!after) return
    // The slide can use one relationship in several pictures, fills or alternate renderings.
    const items = rels.items.filter((rel) =>
      rel.targetMode === "External" || !rel.type.endsWith("/image") || !before.has(rel.id) || after.has(rel.id),
    )
    if (items.length === rels.items.length) return
    pkg.setRels(part.name, { items })
    for (const name of getSlideMediaPartNames(page)) media.delete(name)
  }
  if (!media.size) return
  // Limit cleanup to images detached by this edit. Other slides and masters may still use them.
  const orphans = new Set(getOrphanMediaPartNames(deck))
  pkg.retainParts((part) => !media.has(part.name) || !orphans.has(part.name) || !part.contentType.startsWith("image/"))
}

function relationships(page: SlideData) {
  const doc = new DOMParser().parseFromString(getSlideXmlString(page), "application/xml")
  if (doc.querySelector("parsererror")) return
  return new Set(Array.from(doc.querySelectorAll("*")).flatMap((element) =>
    Array.from(element.attributes).filter((attr) => attr.namespaceURI?.endsWith("/relationships") || attr.name.startsWith("r:"))
      .map((attr) => attr.value),
  ))
}
