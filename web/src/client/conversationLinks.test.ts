import test from 'node:test'
import assert from 'node:assert/strict'
import { sameOriginConversationPath } from './conversationLinks.ts'

test('warm conversation links stay at the exact same service and keep route state', () => {
  const local = 'http://127.0.0.1:5178', id = 'bbbbbbbb-1234-4567-89ab-cccccccccccc'
  const path = `/sessions/${id}`
  assert.equal(sameOriginConversationPath(`${local}${path}?history=1#reply`, local), `${path}?history=1#reply`)
  const scoped = `/workspaces/${id}${path}?layer=file-preview%3Ax`
  assert.equal(sameOriginConversationPath(scoped, local), scoped)
  for (const href of [
    `http://127.0.0.1:5179${path}`, `https://127.0.0.1:5178${path}`,
    `http://user@127.0.0.1:5178${path}`, `blob:${local}${path}`, `//example.test${path}`,
    `/api${path}/snapshot`, `${path}/draft`, `${path}/`, `/sessions/${id}%2fdraft`, '/sessions',
    `/workspaces/not-an-id${path}`, '/sessions/not-an-id', 'http://[',
  ]) assert.equal(sameOriginConversationPath(href, local), undefined, href)
})
