import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { browserSelection, localBrowserArgumentsValid } from './e2e-coverage.ts'
import { root, validationPlan } from './test-scope.ts'

const base = process.env.TEST_BASE || 'HEAD'
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const plan = validationPlan(base)
const { paths, browser: scope } = plan
function sourceHash() {
  const hash = createHash('sha256')
  const changed = [...new Set([
    ...git('diff', '--name-only', '-z', 'HEAD', '--').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
  ].filter(Boolean))].sort()
  for (const path of changed) {
    const file = resolve(root, path)
    hash.update(path).update('\0')
    if (!existsSync(file)) hash.update('deleted')
    else if (lstatSync(file).isSymbolicLink()) hash.update('symlink').update(readlinkSync(file))
    else hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}
const grep = browserSelection(scope.files, plan.deep)
const args = process.argv.slice(2)
if (!localBrowserArgumentsValid(args)) {
  throw new Error('Local checks accept --list, --headed, --max-failures=N, --workers=N, --timeout=N and --reporter=NAME. Use make test e2e for custom filtering.')
}
if (plan.docsOnly) {
  console.log('Only documentation changed (or no diff); no product checks scheduled. Use make test all for explicit full validation.')
  process.exit(0)
}
const before = sourceHash()
const head = git('rev-parse', 'HEAD')
const make = spawnSync('make', [plan.deep ? 'go' : 'go-fast', 'frontend', 'test-e2e-bin'], { cwd: root, stdio: 'inherit' })
if (make.status !== 0) process.exit(make.status ?? 1)
if (plan.native.length) console.log(`This change also requires native evidence: ${plan.native.join(', ')}. Use the PR gate to verify those targets.`)
const output = resolve(root, '.vista/acceptance/local-checks', new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(output, { recursive: true })
const command = ['web/scripts/e2e-check.ts', ...args]
const binary = process.env.VISTA_BIN || resolve(root, '.vista/test-state/bin/vista-e2e' + (process.platform === 'win32' ? '.exe' : ''))
const identity = {
  base, sourceCommit: head.trim(), sourceModified: !!git('status', '--porcelain'), sourceDiffHash: before, paths, ...scope,
  binaryHash: binary ? createHash('sha256').update(readFileSync(binary)).digest('hex') : null,
  selection: grep, command, nativePending: plan.native, listOnly: args.includes('--list'),
}
writeFileSync(resolve(output, 'selection.json'), JSON.stringify(identity, null, 2) + '\n')
console.log(plan.deep ? 'Browser scope: complete coverage (shared or unclassified changes).' : `Browser scope: core smoke + ${scope.files.length} affected spec files.`)
console.log(`Verification record: ${output}`)
const started = performance.now()
const result = spawnSync(process.execPath, command, { cwd: root, stdio: 'inherit', env: { ...process.env, VISTA_BIN: binary, VISTA_E2E_SELECTION: grep || '', PLAYWRIGHT_JSON_OUTPUT_FILE: resolve(output, 'browser.json') } })
const sourceUnchanged = identity.sourceDiffHash === sourceHash() && head === git('rev-parse', 'HEAD')
writeFileSync(resolve(output, 'result.json'), JSON.stringify({ ...identity, sourceUnchanged, durationMs: performance.now() - started, exitCode: result.status, signal: result.signal, error: result.error?.message }, null, 2) + '\n')
if (!sourceUnchanged) console.error('Source changed during verification; rerun checks affected by those changes.')
process.exitCode = !sourceUnchanged ? 1 : (result.status ?? 1) || (identity.listOnly ? 0 : plan.native.length ? 2 : 0)
