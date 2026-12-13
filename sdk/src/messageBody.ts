export const inlineMessageBytes = 64 * 1024
export const imagePreviewBytes = 50 * 1024 * 1024

/** Reflect the service's assembled body, including its JSON-escaped path list. */
export function messageBecomesFile(content: string, paths: string[] = []) {
  const text = content.trim()
  if (text.length > inlineMessageBytes) return true
  const suffix = paths.length ? (text ? '\n\n' : '') + 'Local file attachments (read with tools if needed): ' +
    JSON.stringify(paths).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) : ''
  return new TextEncoder().encode(text + suffix).byteLength > inlineMessageBytes
}
