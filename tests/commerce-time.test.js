const test = require('node:test')
const assert = require('node:assert/strict')

const {
  getMoscowDateKey,
  getUtcDateForMoscow,
  computePaymentDueAtMoscowConfirmation,
  shouldRunMidnightMoscowJob
} = require('../electron/services/commerceTime')

test('getMoscowDateKey converts UTC date to Moscow date', () => {
  // 2026-02-26 21:30 UTC = 2026-02-27 00:30 МСК
  const date = new Date('2026-02-26T21:30:00.000Z')
  assert.equal(getMoscowDateKey(date), '2026-02-27')
})

test('getUtcDateForMoscow converts Moscow time to UTC correctly', () => {
  const utc = getUtcDateForMoscow('2026-02-26', 18, 0, 0)
  assert.equal(utc.toISOString(), '2026-02-26T15:00:00.000Z')
})

test('computePaymentDueAtMoscowConfirmation returns same-day 18:00 МСК deadline before 18:00', () => {
  // 14:59:59 МСК = 11:59:59 UTC
  const now = new Date('2026-02-26T11:59:59.000Z')
  const result = computePaymentDueAtMoscowConfirmation(now)

  assert.equal(result.ok, true)
  assert.equal(result.dueAtIso, '2026-02-26T15:00:00.000Z')
  assert.equal(result.mskDateKey, '2026-02-26')
  assert.equal(result.dueAtMskText, '2026-02-26 18:00 МСК')
})

test('computePaymentDueAtMoscowConfirmation rejects confirmation at 18:00 МСК and later', () => {
  // 18:00:00 МСК = 15:00:00 UTC
  const atDeadline = computePaymentDueAtMoscowConfirmation(new Date('2026-02-26T15:00:00.000Z'))
  assert.equal(atDeadline.ok, false)

  const later = computePaymentDueAtMoscowConfirmation(new Date('2026-02-26T16:10:00.000Z'))
  assert.equal(later.ok, false)
})

test('shouldRunMidnightMoscowJob only returns true once on 00:00 minute МСК', () => {
  // 00:00:10 МСК = 21:00:10 UTC previous day
  const now = new Date('2026-02-26T21:00:10.000Z')

  const first = shouldRunMidnightMoscowJob(now, null)
  assert.equal(first.currentMskDate, '2026-02-27')
  assert.equal(first.isMidnightMinute, true)
  assert.equal(first.shouldRun, true)

  const second = shouldRunMidnightMoscowJob(now, '2026-02-27')
  assert.equal(second.shouldRun, false)

  const nonMidnight = shouldRunMidnightMoscowJob(new Date('2026-02-26T21:01:00.000Z'), null)
  assert.equal(nonMidnight.isMidnightMinute, false)
  assert.equal(nonMidnight.shouldRun, false)
})
