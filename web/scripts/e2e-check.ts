import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

type Result = { status: string; retry: number }
type Case = { projectName: string; expectedStatus: string; results: Result[] }
type Suite = { suites?: Suite[]; specs?: { id: string; tests: Case[] }[] }
type Report = { suites: Suite[]; errors: unknown[] }

export function testCases(report: Report) {
  if (!Array.isArray(report.suites) || !Array.isArray(report.errors) || report.errors.length) {
    throw new Error('Playwright did not produce a complete runner report')
  }
  const found = new Map<string, Case>()
  const visit = (suite: Suite) => {
    for (const spec of suite.specs ?? []) for (const test of spec.tests) {
      const id = `${test.projectName}:${spec.id}`
      if (!spec.id || !test.projectName || found.has(id)) throw new Error(`Invalid or duplicate browser case: ${id}`)
      if (test.expectedStatus !== 'passed') throw new Error(`Required browser case is disabled or expected to fail: ${id}`)
      found.set(id, test)
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  report.suites.forEach(visit)
  return found
}

export function verifyBrowserResults(expected: ReadonlySet<string>, report: Report) {
  const actual = testCases(report)
  if (!expected.size || actual.size !== expected.size) throw new Error('Browser run is missing mandatory cases')
  for (const id of expected) {
    const results = actual.get(id)?.results
    if (results?.length !== 1 || results[0]?.retry !== 0 || results[0]?.status !== 'passed') {
      throw new Error(`Browser case did not pass on its first execution: ${id}`)
    }
  }
  return actual.size
}

function main(args: string[]) {
  const cli = resolve(import.meta.dirname, '../node_modules/playwright/cli.js')
  const config = resolve(import.meta.dirname, '../playwright.config.ts')
  const report = resolve(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE || resolve(import.meta.dirname, '../.vista/test-state/browser-report.json'))
  const listing = `${report}.plan.json`
  const verdict = `${report}.result.json`
  mkdirSync(dirname(report), { recursive: true })
  for (const file of [listing, report, verdict]) rmSync(file, { force: true })
  const empty = args.includes('--allow-empty')
  const list = args.includes('--list')
  const options = args.filter(arg => !['--allow-empty', '--list'].includes(arg) && !arg.startsWith('--reporter='))
  const run = (output: string, ...extra: string[]) => {
    const result = spawnSync(process.execPath, [cli, 'test', `--config=${config}`, '--forbid-only', ...options, ...extra], {
      stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output },
    })
    if (result.error || result.status !== 0) throw result.error || new Error(`Playwright exited with ${result.status ?? result.signal}`)
    return JSON.parse(readFileSync(output, 'utf8')) as Report
  }
  // Only an independently enumerated optional selection may contain zero cases.
  // Never pass --pass-with-no-tests to the actual test execution.
  const planned = testCases(run(listing, '--list', '--reporter=json', ...(empty ? ['--pass-with-no-tests'] : [])))
  console.log(`Browser plan: ${planned.size} case(s)`)
  if (list) return
  const passed = planned.size || !empty ? verifyBrowserResults(new Set(planned.keys()), run(report, '--reporter=list,json')) : 0
  writeFileSync(verdict, JSON.stringify({ status: passed ? 'passed' : 'not-applicable', planned: planned.size, passed }) + '\n')
  console.log(`Browser verdict: ${passed} first-execution pass(es)`)
}

if (import.meta.main) {
  try { main(process.argv.slice(2)) } catch (error) { console.error(error); process.exitCode = 1 }
}
