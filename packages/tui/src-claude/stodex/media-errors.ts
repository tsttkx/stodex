const PDF_MAX_PAGES = 100
const REQUEST_MAX_SIZE = "32 MB"

export function getPdfTooLargeErrorMessage() {
  return `PDF too large (max ${PDF_MAX_PAGES} pages, ${REQUEST_MAX_SIZE}). Try extracting the text or using a smaller file.`
}

export function getPdfPasswordProtectedErrorMessage() {
  return "PDF is password protected. Extract or convert it before retrying."
}

export function getPdfInvalidErrorMessage() {
  return "The PDF file is invalid. Convert it to text or use a different file."
}

export function getImageTooLargeErrorMessage() {
  return "Image is too large. Resize it or use a smaller image."
}

export function getRequestTooLargeErrorMessage() {
  return `Request too large (max ${REQUEST_MAX_SIZE}). Try again with a smaller file.`
}
