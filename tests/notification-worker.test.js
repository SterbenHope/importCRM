const test = require('node:test')
const assert = require('node:assert/strict')

const {
  parseChatIdList,
  getNotificationConfig,
  formatNotificationText
} = require('../electron/services/notificationWorker')

test('parseChatIdList parses string and removes duplicates', () => {
  const ids = parseChatIdList('123, 456\n123;789 456')
  assert.deepEqual(ids, ['123', '456', '789'])
})

test('getNotificationConfig reads booleans and chat ids from store', () => {
  const store = {
    get(key) {
      const data = {
        telegramNotificationsEnabled: 'true',
        telegramNotificationsDryRun: 'false',
        telegramBotToken: 'token',
        telegramManagerChatIds: '1,2',
        telegramAdminChatIds: ['3', '4'],
        telegramWorkChatId: '5'
      }
      return data[key]
    }
  }

  const cfg = getNotificationConfig(store)
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.dryRun, false)
  assert.equal(cfg.botToken, 'token')
  assert.deepEqual(cfg.managerChatIds, ['1', '2'])
  assert.deepEqual(cfg.adminChatIds, ['3', '4'])
  assert.deepEqual(cfg.workChatIds, ['5'])
})

test('formatNotificationText formats order and catalog events', () => {
  const orderText = formatNotificationText(
    { event_type: 'order_confirmed_awaiting_payment', audience_type: 'customer_dm' },
    {
      orderCode: 'ORD-000001',
      supplierName: 'Поставщик А',
      customerName: 'Иван',
      telegramUsername: 'ivan',
      companyName: 'ООО Ромашка',
      companyInn: '7701234567',
      totalQty: 3,
      totalAmountRub: 12500,
      paymentDueAtMsk: '26.02.2026 18:00 МСК',
      status: 'awaiting_payment'
    }
  )
  assert.ok(orderText.includes('Заказ подтвержден менеджером'))
  assert.ok(orderText.includes('ORD-000001'))
  assert.ok(orderText.includes('Поставщик: Поставщик А'))
  assert.ok(orderText.includes('18:00 МСК'))

  const catalogText = formatNotificationText(
    { event_type: 'supplier_catalog_updated', audience_type: 'all_bot_users' },
    { supplierName: 'Поставщик Б', itemsCount: 12, totalQty: 77, totalAmountRub: 123456.78 }
  )
  assert.ok(catalogText.includes('Каталог обновлен'))
  assert.ok(catalogText.includes('Товаров: 12'))
  assert.ok(catalogText.includes('Сумма:'))
  const expiredText = formatNotificationText(
    { event_type: 'payment_expired', audience_type: 'customer_dm' },
    { orderCode: 'ORD-000002', status: 'expired' }
  )
  assert.ok(expiredText.includes('\u0421\u0440\u043e\u043a \u043e\u043f\u043b\u0430\u0442\u044b \u0438\u0441\u0442\u0435\u043a'))
  assert.ok(expiredText.includes('ORD-000002'))

})
