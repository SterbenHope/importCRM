const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { parseCategorizedWorkbook, replaceSupplierCatalog } = require('../electron/database/catalog')
const { generateOutputExcel } = require('../src/services/excelWriter')
const { CATEGORY_NAMES } = require('../src/services/categories')

function createCategorizedMap() {
  const map = new Map()
  for (const name of CATEGORY_NAMES) {
    map.set(name, [])
  }
  return map
}

async function buildSampleParsedItems() {
  const categorized = createCategorizedMap()
  categorized.get('Стройматериалы').push({
    rowNumber: 1,
    name: 'Краска белая',
    unit: 'л',
    code: 'B2',
    qty: 3,
    amount: 1500,
    category: 'Стройматериалы'
  })
  categorized.get('Прочее').push({
    rowNumber: 2,
    name: 'Неизвестный товар',
    unit: 'шт',
    code: 'X1',
    qty: 2,
    amount: 700,
    category: 'Прочее'
  })

  const buffer = await generateOutputExcel(categorized, { name: 'Тест Поставщик', inn: '1234567890' })
  return parseCategorizedWorkbook(Buffer.from(buffer))
}

function cleanupSqliteFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`)
    } catch (_) {
      // ignore
    }
  }
}

test('parseCategorizedWorkbook reads qty and amount from generated categorized workbook', async () => {
  const parsedItems = await buildSampleParsedItems()

  assert.equal(parsedItems.length, 2)
  assert.equal(parsedItems.find(i => i.productCode === 'B2').qtyTotal, 3)
  assert.equal(parsedItems.find(i => i.productCode === 'B2').amountRub, 1500)
  assert.equal(parsedItems.find(i => i.productCode === 'X1').qtyTotal, 2)
  assert.equal(parsedItems.find(i => i.productCode === 'X1').amountRub, 700)
  assert.equal(parsedItems.find(i => i.productCode === 'X1').categoryName, 'Прочее')
})

test('replaceSupplierCatalog stores qty/amount and fully replaces supplier catalog', async (t) => {
  const parsedItems = await buildSampleParsedItems()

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
    `crm-import-catalog-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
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

  const supplierRes = db.prepare('INSERT INTO suppliers (name, inn) VALUES (?, ?)').run('Тест Поставщик', '1234567890')
  const supplierId = Number(supplierRes.lastInsertRowid)

  const firstPublish = replaceSupplierCatalog(db, {
    supplierId,
    supplierName: 'Тест Поставщик',
    items: parsedItems
  })

  assert.equal(firstPublish.deletedItems, 0)
  assert.equal(firstPublish.insertedItems, 2)
  assert.equal(firstPublish.totalQty, 5)
  assert.equal(firstPublish.totalAmountRub, 2200)
  assert.ok(firstPublish.outboxEventId > 0)

  const rows = db.prepare(`
    SELECT product_code, category_name, qty_total, qty_available, amount_rub
    FROM catalog_items
    WHERE supplier_id = ?
    ORDER BY product_code
  `).all(supplierId)

  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    product_code: 'B2',
    category_name: 'Стройматериалы',
    qty_total: 3,
    qty_available: 3,
    amount_rub: 1500
  })
  assert.deepEqual(rows[1], {
    product_code: 'X1',
    category_name: 'Прочее',
    qty_total: 2,
    qty_available: 2,
    amount_rub: 700
  })

  const outboxBefore = db.prepare(`
    SELECT event_type, audience_type, payload_json
    FROM notification_outbox
    WHERE supplier_id = ?
    ORDER BY id
  `).all(supplierId)
  assert.equal(outboxBefore.length, 1)
  assert.equal(outboxBefore[0].event_type, 'supplier_catalog_updated')
  assert.equal(outboxBefore[0].audience_type, 'all_bot_users')
  const payload = JSON.parse(outboxBefore[0].payload_json)
  assert.equal(payload.supplierId, supplierId)
  assert.equal(payload.itemsCount, 2)
  assert.equal(payload.totalQty, 5)
  assert.equal(payload.totalAmountRub, 2200)

  const secondPublish = replaceSupplierCatalog(db, {
    supplierId,
    supplierName: 'Тест Поставщик',
    items: [parsedItems[0]]
  })

  assert.equal(secondPublish.deletedItems, 2)
  assert.equal(secondPublish.insertedItems, 1)

  const countAfter = db.prepare('SELECT COUNT(*) AS cnt FROM catalog_items WHERE supplier_id = ?').get(supplierId).cnt
  assert.equal(countAfter, 1)

  const refreshCount = db.prepare('SELECT COUNT(*) AS cnt FROM catalog_refresh_log WHERE supplier_id = ?').get(supplierId).cnt
  assert.equal(refreshCount, 2)
})
