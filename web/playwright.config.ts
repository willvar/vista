import { defineConfig } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { availableParallelism, tmpdir } from 'node:os'
import { responsiveGrep } from './scripts/e2e-coverage.ts'

if (!process.env.VISTA_CHROME) throw new Error('Set VISTA_CHROME to the isolated test browser executable')
const excluded = (tag: string) => new RegExp(`${tag}\\b${process.env.VISTA_E2E_EXCLUDE_SMOKE ? '|@smoke\\b' : ''}`)
const runtime = resolve(import.meta.dirname, '.vista/test-state')
const selection = process.env.VISTA_E2E_SELECTION
const mobileGrep = selection ? new RegExp(`(?=.*(?:${responsiveGrep.source}))(?=.*(?:${selection}))`) : responsiveGrep
mkdirSync(runtime, { recursive: true })
// Playwright's temporary browser profiles must also stay on disk.
const browserTmp = process.env.VISTA_BROWSER_TMPDIR || (process.env.CI ? tmpdir() : runtime)
mkdirSync(browserTmp, { recursive: true })
process.env.TMPDIR = browserTmp

export default defineConfig({
  testDir: './e2e',
  outputDir: resolve(runtime, 'e2e-results'),
  globalSetup: './scripts/e2e-setup.ts',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : Math.min(4, availableParallelism()),
  // Repeat a failed case once for diagnostics, never to turn a failure green.
  retries: 1,
  failOnFlakyTests: true,
  reporter: [['list'], ['html', { outputFolder: resolve(runtime, 'e2e-report'), open: 'never' }]],
  use: {
    browserName: 'chromium',
    headless: true,
    locale: 'en-US',
    actionTimeout: 8_000,
    // Keep the original failed interaction, not the potentially passing retry.
    trace: { mode: 'retain-on-first-failure', screenshots: false },
    screenshot: 'only-on-failure',
    launchOptions: {
      executablePath: process.env.VISTA_CHROME,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
    },
  },
  projects: [
    { name: 'desktop', grep: selection ? new RegExp(selection) : undefined, grepInvert: excluded('@mobile-only'), use: { viewport: { width: 1440, height: 900 } } },
    { name: 'mobile-portrait', grep: mobileGrep, grepInvert: excluded('@desktop-only'), use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: 'mobile-landscape', grep: mobileGrep, grepInvert: excluded('@desktop-only'), use: { viewport: { width: 568, height: 320 }, isMobile: true, hasTouch: true } },
  ],
})
