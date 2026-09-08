const DATA_URI_RE = /^data:([^;]+);base64,(.+)$/

/** Claude BashTool's data-URI recognition boundary, limited to image output. */
export const parseImageDataUri = (value: string) => {
  const match = value.trim().match(DATA_URI_RE)
  if (!match || !match[1] || !match[2] || !/^image\//i.test(match[1])) return
  return { mediaType: match[1], data: match[2] }
}

