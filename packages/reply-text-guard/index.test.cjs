'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { answerTextRejected, questionTextRejected } = require('./index.cjs')

test('a question that names an internal id is rejected', () => {
  assert.equal(questionTextRejected('which namespace should I use?'), true)
  assert.equal(questionTextRejected('Which team?'), false)
})

test('an answer discloses an id only when it introduces a value', () => {
  assert.equal(answerTextRejected('namespace prod'), true)
  assert.equal(answerTextRejected('the namespace is prod-ns-01'), true)
  assert.equal(answerTextRejected('deploy to the staging namespace'), false)
  assert.equal(answerTextRejected('never mind'), false)
})

test('a credential-shaped answer is rejected and the check does not keep the value', () => {
  const secret = 'bearer fixture-token'
  assert.equal(answerTextRejected(secret), true)
  assert.equal(JSON.stringify({ rejected: answerTextRejected(secret) }).includes(secret), false)
})
