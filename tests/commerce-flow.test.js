const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const {
  upsertCustomerProfile,
  createReservationOrder,
  managerConfirmOrder,
  runAutoCancelExpiredOrders,
  ORDER_STATUS
} = require('../electron/database/commerce')

function cleanupSqliteFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`)
    } catch (_) {
      // ignore
    }
  }
}

test('reservation -> manager confirm -> midnight auto-cancel restores stock (integration)', (t) => {
  let initDatabase
  try {
    ;({ initDatabase } = require('../electron/database/init'))
  } catch (err) {
    if (err && err.code === 'ERR_DLOPEN_FAILED') {
      t.skip(`better-sqlite3 not available for current Node runtime: ${err.message}`)
      return
    }
    throw err
  }

  const dbPath = path.join(
    os.tmpdir(),
    `crm-import-commerce-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  )

  let db
  try {
    db = initDatabase(dbPath)
  } catch (err) {
    if (err && err.code === 'ERR_DLOPEN_FAILED') {
      t.skip(`better-sqlite3 not available for current Node runtime: ${err.message}`)
      return
    }
    throw err
  }

  t.after(() => {
    try {
      db.close()
    } catch (_) {
      // ignore
    }
    cleanupSqliteFiles(dbPath)
  })

  const supplierRes = db.prepare('INSERT INTO suppliers (name, inn) VALUES (?, ?)').run('Поставщик А', '123456789012')
  const supplierId = Number(supplierRes.lastInsertRowid)

  const itemRes = db.prepare(`
    INSERT INTO catalog_items (
      supplier_id, category_name, product_name, product_code, unit,
      qty_total, qty_available, amount_rub, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
  `).run(supplierId, 'Стройматериалы', 'Краска фасадная', 'KR-1', 'шт', 10, 10, 5000)
  const catalogItemId = Number(itemRes.lastInsertRowid)

  const profile = upsertCustomerProfile(db, {
    telegramUserId: '100500',
    telegramUsername: 'client_a',
    telegramChatId: '100500',
    fullName: 'Иван Иванов',
    companyName: 'ООО Ромашка',
    companyInn: '7701234567'
  })
  assert.ok(profile.customer.id > 0)
  assert.equal(profile.companies.length, 1)

  const order = createReservationOrder(db, {
    telegramUserId: '100500',
    supplierId,
    companyId: profile.companies[0].id,
    items: [{ catalogItemId, qty: 4 }]
  })

  assert.equal(order.status, ORDER_STATUS.RESERVED)
  assert.equal(order.total_qty, 4)
  assert.equal(order.total_amount_rub, 2000)

  const stockAfterReserve = db.prepare('SELECT qty_available FROM catalog_items WHERE id = ?').get(catalogItemId)
  assert.equal(stockAfterReserve.qty_available, 6)

  const confirm = managerConfirmOrder(db, {
    orderId: order.id,
    managerUserLabel: 'manager1',
    actorId: 'manager1',
    // 17:30 МСК = 14:30 UTC
    now: '2026-02-26T14:30:00.000Z'
  })

  assert.equal(confirm.order.status, ORDER_STATUS.AWAITING_PAYMENT)
  assert.equal(confirm.dueAtIso, '2026-02-26T15:00:00.000Z')

  const autoCancel = runAutoCancelExpiredOrders(db, {
    // 00:00 МСК следующего дня = 2026-02-26T21:00:00.000Z
    now: '2026-02-26T21:00:00.000Z'
  })

  assert.equal(autoCancel.cancelled, 1)
  assert.deepEqual(autoCancel.orderIds, [order.id])

  const finalOrder = db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id)
  assert.equal(finalOrder.status, ORDER_STATUS.EXPIRED)

  const stockAfterCancel = db.prepare('SELECT qty_available FROM catalog_items WHERE id = ?').get(catalogItemId)
  assert.equal(stockAfterCancel.qty_available, 10)

  const outboxCount = db.prepare('SELECT COUNT(*) AS cnt FROM notification_outbox').get().cnt
  assert.ok(outboxCount >= 3)
})
