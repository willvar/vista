import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('reply CSP authorizes only the exact bundled bridge', () => {
  const raw = (file: string) => readFileSync(new URL(`../ui/${file}`, import.meta.url), 'utf8')
  const script = `${raw('htmlReplySelection.js')}\n;\n${raw('htmlReplyFrame.js')}`.replace(/\r\n?/g, '\n')
  const shell = readFileSync(new URL('../ui/htmlReply.ts', import.meta.url), 'utf8')
  const digest = createHash('sha256').update(script).digest('base64')
  assert.equal(shell.match(/frameScriptHash = '([^']+)'/)?.[1], `sha256-${digest}`)
  assert.doesNotMatch(script, /<\/script/i)
})
