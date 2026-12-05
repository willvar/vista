import { buildControls } from './build-controls.ts'
import { resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { controlAssets } from '../e2e/frontend-server'

// The application is built by make before Playwright starts. Build the separate
// control-contract page once too, rather than transforming it in every worker.
export default async function setup() {
  await buildControls(controlAssets)
  const runtime = resolve(import.meta.dirname, '../.vista/test-state')
  await mkdir(runtime, { recursive: true })
  const preparations = await mkdtemp(resolve(runtime, 'preparations-'))
  process.env.VISTA_E2E_PREPARATIONS = preparations
  const storageFixture = resolve(preparations, process.platform === 'win32' ? 'resource-storage-fixture.exe' : 'resource-storage-fixture')
  await promisify(execFile)('go', ['build', '-o', storageFixture, './scripts/resource_storage_fixture'], {
    cwd: resolve(import.meta.dirname, '../..'), env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '0' }, timeout: 120_000,
  })
  process.env.VISTA_E2E_STORAGE_FIXTURE = storageFixture
  return () => rm(preparations, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
