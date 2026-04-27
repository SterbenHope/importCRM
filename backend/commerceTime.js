const MSK_OFFSET_MINUTES = 180
const MSK_OFFSET_MS = MSK_OFFSET_MINUTES * 60 * 1000

function toDate(value) {
  if (!value) return new Date()
  return value instanceof Date ? value : new Date(value)
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function toMoscowShifted(dateInput) {
  const date = toDate(dateInput)
  return new Date(date.getTime() + MSK_OFFSET_MS)
}

function getMoscowDateParts(dateInput = new Date()) {
  const shifted = toMoscowShifted(dateInput)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds()
  }
}

function getMoscowDateKey(dateInput = new Date()) {
  const p = getMoscowDateParts(dateInput)
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
}

function getUtcDateForMoscow(dateKey, hour = 0, minute = 0, second = 0) {
  const [year, month, day] = String(dateKey).split('-').map(Number)
  if (!year || !month || !day) {
    throw new Error('Invalid Moscow date key')
  }
  return new Date(Date.UTC(year, month - 1, day, hour - 3, minute, second))
}

function formatMoscowDateTime(dateInput = new Date()) {
  const p = getMoscowDateParts(dateInput)
  return `${pad2(p.day)}.${pad2(p.month)}.${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`
}

function computePaymentDueAtMoscowConfirmation(nowInput = new Date()) {
  const now = toDate(nowInput)
  const msk = getMoscowDateParts(now)
  const mskDateKey = getMoscowDateKey(now)

  // Если уже после 18:00 — срок оплаты завтра до 18:00
  let dueAt
  let dueDateKey = mskDateKey
  if (msk.hour > 18 || (msk.hour === 18 && (msk.minute > 0 || msk.second > 0))) {
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000)
    dueDateKey = getMoscowDateKey(tomorrow)
    dueAt = getUtcDateForMoscow(dueDateKey, 18, 0, 0)
  } else {
    dueAt = getUtcDateForMoscow(mskDateKey, 18, 0, 0)
  }

  return {
    ok: true,
    dueAt,
    dueAtIso: dueAt.toISOString(),
    dueAtMskText: `${dueDateKey} 18:00 МСК`,
    mskDateKey
  }
}

function getMoscowDayStartUtc(nowInput = new Date()) {
  const mskDateKey = getMoscowDateKey(nowInput)
  return getUtcDateForMoscow(mskDateKey, 0, 0, 0)
}

function shouldRunMidnightMoscowJob(nowInput = new Date(), lastRunMskDate = null) {
  const parts = getMoscowDateParts(nowInput)
  const currentMskDate = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
  const isMidnightMinute = parts.hour === 0 && parts.minute === 0

  return {
    shouldRun: isMidnightMinute && lastRunMskDate !== currentMskDate,
    currentMskDate,
    isMidnightMinute
  }
}

module.exports = {
  MSK_OFFSET_MINUTES,
  getMoscowDateParts,
  getMoscowDateKey,
  getUtcDateForMoscow,
  getMoscowDayStartUtc,
  formatMoscowDateTime,
  computePaymentDueAtMoscowConfirmation,
  shouldRunMidnightMoscowJob
}
