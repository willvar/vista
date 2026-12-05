import test from 'node:test'
import assert from 'node:assert/strict'
import { filePreviewKey, filePreviewPath, filePreviewType, isMarkdownFile, readFileTextPage, textPageCount } from '../ui/filePreview.ts'

test('preview references are bound to the current Profile and conversation', () => {
  const scope = new URL('http://localhost/profiles/example/api/sessions/current/')
  const hash = 'a'.repeat(64)
  assert.equal(filePreviewKey(scope.href + 'resources/' + hash, scope, scope.origin), 'resource/' + hash)
  assert.equal(filePreviewKey(scope.href + 'messages/one/images/0', scope, scope.origin), 'attachment/one/0')
  assert.equal(filePreviewKey(scope.href.replace('/current/', '/other/') + 'resources/' + hash, scope, scope.origin), undefined)
  assert.equal(filePreviewKey('https://example.test' + scope.pathname + 'resources/' + hash, scope, scope.origin), undefined)
  assert.equal(filePreviewPath('current', 'attachment/one/0'), '/sessions/current/messages/one/images/0')
  assert.equal(filePreviewPath('current', 'attachment/../0'), undefined)
  assert.equal(filePreviewType('audio/wave'), 'audio')
  assert.equal(filePreviewType('text/plain; charset=utf-8'), 'text')
  assert.equal(filePreviewType('text/html'), undefined)
  assert.equal(filePreviewType('application/zip'), undefined)
})

test('only supported stored image media types use the image viewer', () => {
  for (const type of ['image/jpeg', 'image/png', 'image/gif', 'image/webp']) {
    assert.equal(filePreviewType(type), 'image')
  }
  assert.equal(filePreviewType('IMAGE/JPEG; example=value'), 'image')
  assert.equal(filePreviewType('image/svg+xml'), undefined)
  assert.equal(filePreviewType('application/octet-stream'), undefined)
})

test('Markdown source is available for Markdown extensions or a declared Markdown media type', () => {
  assert.equal(isMarkdownFile('README.MD', 'text/plain'), true)
  assert.equal(isMarkdownFile('notes', 'TEXT/X-MARKDOWN; charset=utf-8'), true)
  assert.equal(isMarkdownFile('data.json', 'application/json'), false)
})

const chunk = 256 * 1024
const signal = new AbortController().signal

function serving(text: string) {
  const bytes = new TextEncoder().encode(text), ranges: string[] = []
  const fetcher: typeof fetch = async (_url, init) => {
    const range = new Headers(init?.headers).get('Range')!
    ranges.push(range)
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!
    return new Response(bytes.slice(Number(start), Number(end) + 1), { status: 206,
      headers: { 'Content-Type': 'text/plain', 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } })
  }
  return { size: bytes.length, fetcher, ranges }
}

test('read text pages independently, aligning to lines, UTF-8 and CRLF without losing bytes', async () => {
  for (const [a, b] of [
    ['a'.repeat(chunk - 20) + '\n', 'next line 数字'],
    ['b'.repeat(chunk - 1), '🪐汉字'],
    ['c'.repeat(chunk - 1), '\r\n下一行'],
    ['\uFEFF' + 'd'.repeat(chunk - 8) + '\n', '\uFEFF前缀'],
  ]) {
    const source = a! + b! + '末尾'.repeat(20)
    const { size, fetcher, ranges } = serving(source)
    assert.equal(textPageCount(size), 2)
    const second = await readFileTextPage('/local', size, 1, signal, fetcher)
    const first = await readFileTextPage('/local', size, 0, signal, fetcher)
    assert.equal(first + second, source.replace(/^\uFEFF/, ''))
    assert.equal(first, a!.replace(/^\uFEFF/, ''))
    assert.equal(ranges[0], `bytes=${chunk - 4096}-${size - 1}`)
    assert.equal(ranges[1], `bytes=0-${chunk}`)
  }
})

test('text previews remain bounded and reject a missing or mismatched nonzero range', async () => {
  const data = 'a'.repeat(270 * 1024)
  const ignore: typeof fetch = async () => new Response(data, { headers: { 'Content-Type': 'text/plain' } })
  assert.equal((await readFileTextPage('/local', data.length, 0, signal, ignore)).length, chunk)
  await assert.rejects(readFileTextPage('/local', data.length, 1, signal, ignore), /range/)
  await assert.rejects(readFileTextPage('/local', data.length, 1, signal, async () => new Response(data, {
    status: 206, headers: { 'Content-Type': 'text/plain', 'Content-Range': `bytes 0-${data.length - 1}/${data.length}` },
  })), /range/)
  assert.equal(await readFileTextPage('/local', 0, 0, signal, async () => { throw new Error('empty file requested') }), '')
})
