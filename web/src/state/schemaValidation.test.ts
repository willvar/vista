import assert from 'node:assert/strict'
import test from 'node:test'
import { createAjv } from '@jsonforms/core'
import { validationMessage } from '../schema/validation.ts'

const ajv = createAjv({ useDefaults: false, coerceTypes: false, removeAdditional: false, strictNumbers: true, logger: false })
const t = (key: string) => key

function messagesFor(schema: object, data: unknown): string[] {
  const validate = ajv.compile(schema)
  if (validate(data)) return []
  return (validate.errors ?? []).map(error => validationMessage(error, t)).filter(Boolean)
}

test('required non-blank strings report required when empty and invalid when whitespace-only', () => {
  const schema = {
    type: 'object',
    required: ['project'],
    properties: {
      project: { type: 'string', minLength: 1, pattern: '\\S' },
    },
  }
  assert.deepEqual(messagesFor(schema, { project: '' }), ['configFieldRequired'])
  assert.deepEqual(messagesFor(schema, { project: '   ' }), ['configFieldInvalid'])
  assert.deepEqual(messagesFor(schema, { project: '\t \n' }), ['configFieldInvalid'])
  assert.deepEqual(messagesFor(schema, { project: 'example-project' }), [])
})

test('non-space patterns report required on empty with minLength and invalid on spaces', () => {
  const schema = {
    type: 'object',
    required: ['custom'],
    properties: {
      custom: { type: 'string', minLength: 1, pattern: '[^ ]' },
    },
  }
  assert.deepEqual(messagesFor(schema, { custom: '' }), ['configFieldRequired'])
  assert.deepEqual(messagesFor(schema, { custom: '   ' }), ['configFieldInvalid'])
  assert.deepEqual(messagesFor(schema, { custom: 'Vista/1.0' }), [])
})
