import assert from 'node:assert/strict'
import test from 'node:test'
import { testCases, verifyBrowserResults } from './e2e-check.ts'

const result = (status: string, retry = 0) => ({ status, retry })
const report = (results = [result('passed')], expectedStatus = 'passed', id = 'case') => ({
  errors: [], suites: [{ suites: [{ specs: [{ id, tests: [{ projectName: 'desktop', expectedStatus, results }] }] }] }],
})
const planned = new Set(testCases(report([])).keys())

test('only a complete first-pass execution is evidence', () => {
  assert.equal(verifyBrowserResults(planned, report()), 1)
  for (const bad of [report([]), report([result('skipped')]), report([result('failed'), result('passed', 1)]),
    report([result('passed', 1)]), report([result('passed')], 'passed', 'other')]) {
    assert.throws(() => verifyBrowserResults(planned, bad), /first execution/)
  }
  assert.throws(() => verifyBrowserResults(new Set(), { suites: [], errors: [] }), /missing/)
  assert.throws(() => testCases(report([], 'skipped')), /disabled/)
  assert.throws(() => testCases({ ...report(), errors: ['setup failed'] }), /complete runner report/)
})
