// The serving Vista instance sets this mode in the initial document, independently
// of the browser viewport and any native client bridge.
export const hostCapabilities = {
  openCodeImport: document.documentElement.dataset.vistaHost !== 'mobile-app',
} as const
