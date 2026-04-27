const test = require('node:test')
const assert = require('node:assert/strict')

const {
  getTelegramBotConfig,
  parseBotCommand,
  parseSetProfileArg,
  parseReserveItemsArg
} = require('../electron/services/telegramBotWorker')

test('parseBotCommand parses command, strips mention and keeps args', () => {
  const cmd = parseBotCommand('/reserve@mybot 123:2,456:1')
  assert.deepEqual(cmd, {
    command: 'reserve',
    argsText: '123:2,456:1',
    raw: '/reserve@mybot 123:2,456:1'
  })
})

test('parseSetProfileArg parses profile payload', () => {
  const parsed = parseSetProfileArg('Иван Иванов | ООО Ромашка | 7701234567')
  assert.deepEqual(parsed, {
    fullName: 'Иван Иванов',
    companyName: 'ООО Ромашка',
    companyInn: '7701234567'
  })
})

test('parseReserveItemsArg parses multiple reserve items', () => {
  const items = parseReserveItemsArg('12:2, 44:1.5')
  assert.deepEqual(items, [
    { catalogItemId: 12, qty: 2 },
    { catalogItemId: 44, qty: 1.5 }
  ])
})

test('getTelegramBotConfig reads defaults and overrides', () => {
  const store = {
    get(key) {
      const data = {
        telegramBotEnabled: 'true',
        telegramBotToken: 'abc',
        telegramBotPollDelayMs: '3000',
        telegramBotLongPollTimeoutSec: '10',
        telegramBotCatalogLimit: '20',
        telegramBotAllowedUserIds: '1,2 3',
        telegramMiniAppUrl: 'https://example.com/miniapp'
      }
      return data[key]
    }
  }

  const cfg = getTelegramBotConfig(store)
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.token, 'abc')
  assert.equal(cfg.pollDelayMs, 3000)
  assert.equal(cfg.longPollTimeoutSec, 10)
  assert.equal(cfg.catalogLimit, 20)
  assert.deepEqual(cfg.allowedUserIds, ['1', '2', '3'])
  assert.equal(cfg.miniAppUrl, 'https://example.com/miniapp')
})
