import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('reply CSP authorizes only the exact bundled bridge', () => {
  const script = readFileSync(new URL('../ui/htmlReplyFrame.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
  const shell = readFileSync(new URL('../ui/htmlReply.ts', import.meta.url), 'utf8')
  const digest = createHash('sha256').update(script).digest('base64')
  assert.equal(shell.match(/frameScriptHash = '([^']+)'/)?.[1], `sha256-${digest}`)
  assert.doesNotMatch(script, /<\/script/i)
})
