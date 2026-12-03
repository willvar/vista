import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { browserSelection, browserSpecs, validationScope } from './e2e-coverage.ts'

export const root = resolve(import.meta.dirname, '../..')
export const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

export function validationPlan(base: string, source?: string) {
  let paths: string[] | undefined
  try {
    const commit = git('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim()
    if (source) git('merge-base', '--is-ancestor', commit, source)
    paths = git('diff', '--no-renames', '--name-only', '-z', commit, ...(source ? [source] : []), '--').split('\0').filter(Boolean)
    if (!source) paths.push(...git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean))
    paths = [...new Set(paths)].sort()
  } catch {
    // An unavailable or non-ancestor base cannot prove an unaffected path.
    paths = undefined
  }
  return { paths, ...validationScope(paths, browserSpecs(resolve(root, 'web/e2e'))) }
}

if (import.meta.main) {
  const [base, source] = process.argv.slice(2)
  const plan = validationPlan(base || '', source)
  console.log(JSON.stringify(plan, null, 2))
  if (process.env.GITHUB_OUTPUT) {
    const { docsOnly, deep, browser, native, mobile } = plan
    const affected = browser.files.length > 0 && !deep
    const selection = affected ? browserSelection(browser.files) : ''
    if (selection?.includes('\n') || selection?.includes('\r')) throw new Error('Invalid browser selection')
    appendFileSync(process.env.GITHUB_OUTPUT, `docs_only=${docsOnly}\ndeep=${deep}\naffected=${affected}\nselection=${selection}\nnative=${JSON.stringify(native)}\nmobile=${mobile}\n`)
  }
}
