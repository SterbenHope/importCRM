const test = require('node:test')
const assert = require('node:assert/strict')

const { normalizeResultsForBatch } = require('../src/services/categorizer')

test('normalizeResultsForBatch keeps direct row matches', () => {
  const batch = [
    { rowNumber: 4, name: 'A' },
    { rowNumber: 5, name: 'B' },
    { rowNumber: 6, name: 'C' }
  ]
  const input = [
    { row: 4, cat: 'Прочее' },
    { row: 5, cat: 'Прочее' },
    { row: 6, cat: 'Прочее' }
  ]

  const normalized = normalizeResultsForBatch(batch, input)
  assert.equal(normalized.missing.length, 0)
  assert.deepEqual(normalized.results.map((x) => x.row), [4, 5, 6])
})

test('normalizeResultsForBatch maps ordinal row fallback when model returns row=1..N', () => {
  const batch = [
    { rowNumber: 4, name: 'A' },
    { rowNumber: 5, name: 'B' },
    { rowNumber: 6, name: 'C' }
  ]
  const input = [
    { n: 1, row: 1, cat: 'Прочее' },
    { n: 2, row: 2, cat: 'Прочее' },
    { n: 3, row: 3, cat: 'Прочее' }
  ]

  const normalized = normalizeResultsForBatch(batch, input)
  assert.equal(normalized.missing.length, 0)
  assert.deepEqual(normalized.results.map((x) => x.row), [4, 5, 6])
})

