import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'

export function buildControls(outDir: string, base = '/') {
  return build({
    configFile: false,
    root: resolve(import.meta.dirname, '../e2e/controls'),
    base,
    plugins: [vue()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true, reportCompressedSize: false },
  })
}
