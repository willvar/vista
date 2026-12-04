import test from 'node:test'
import assert from 'node:assert/strict'
import { conversationResourceLink, filePresentation, playableVideo } from '../ui/messageFile.ts'

test('file style follows the actual filename even when storage classifies Office files as ZIP', () => {
  assert.deepEqual(filePresentation('样例.XLSX', 'application/zip', 1536), { kind: 'table', detail: 'XLSX · 1.5 KiB' })
  assert.deepEqual(filePresentation('说明.pdf'), { kind: 'pdf', detail: 'PDF' })
  assert.deepEqual(filePresentation('未命名文件'), { kind: 'file', detail: '' })
  assert.equal(playableVideo('片段.WebM'), true)
  assert.equal(playableVideo('不是视频.mp4', 'application/pdf'), false)
})

test('model links can reference only the current conversation in its active Profile', () => {
  const scoped = new URL('http://localhost/profiles/test-profile/api/sessions/current/resources/')
  const hash = 'f'.repeat(64), path = `/api/sessions/current/resources/${hash}`
  assert.equal(conversationResourceLink(path, scoped, scoped.origin)?.href, scoped.href + hash)
  assert.equal(conversationResourceLink(scoped.href + hash, scoped, scoped.origin)?.href, scoped.href + hash)
  for (const href of ['https://example.test' + path, path.replace('current', 'previous'),
    '/profiles/other' + path, path + '/extra', path.replace(hash, 'manifest.json'), 'file:///tmp/example.pdf', 'http://user@localhost' + path]) {
    assert.equal(conversationResourceLink(href, scoped, scoped.origin), undefined)
  }
})
