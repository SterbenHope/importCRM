/* eslint-disable no-console */
'use strict'

require('dotenv').config({ path: require('path').join(__dirname, '.env') })

const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const { URL } = require('url')
const { Pool } = require('pg')
const {
  getMoscowDateKey,
  getMoscowDayStartUtc,
  shouldRunMidnightMoscowJob,
  computePaymentDueAtMoscowConfirmation,
  formatMoscowDateTime
} = require('./commerceTime')

const ExcelJS = require('exceljs')
const { parseInputExcel } = require('../src/services/excelParser')
const { categorizeProducts } = require('../src/services/categorizer')
const { hashProductName } = require('../src/services/claudeApi')
const { generateOutputExcel } = require('../src/services/excelWriter')
const { CATEGORIES, CATEGORY_NAMES } = require('../src/services/categories')

const CATEGORY_BY_SHEET = new Map(CATEGORIES.map(cat => [cat.sheet_name, cat.name]))
const CATEGORY_SET = new Set(CATEGORY_NAMES)

async function parseCategorizedWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer)
  const items = []
  for (const [sheetName, defaultCategory] of CATEGORY_BY_SHEET.entries()) {
    const sheet = workbook.getWorksheet(sheetName)
    if (!sheet || sheet.rowCount < 2) continue
    for (let rowNum = 2; rowNum <= sheet.rowCount; rowNum++) {
      const row = sheet.getRow(rowNum)
      const productName = String(row.getCell(2).value || '').trim()
      if (!productName) continue
      // Column layout (excelWriter.js): №(1) Наименование(2) Код(3) Количество(4) Цена(5) Сумма(6) Категория(7) Примечание(8)
      const rowCategory = String(row.getCell(7).value || '').trim()
      const categoryName = CATEGORY_SET.has(rowCategory) ? rowCategory : defaultCategory
      const readNum = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0 }
      items.push({
        sourceSheetName: sheetName,
        sourceRowNumber: Number(row.getCell(1).value) || null,
        categoryName,
        productName,
        productCode: String(row.getCell(3).value || '').trim() || null,
        qtyTotal: readNum(row.getCell(4).value),
        unitPriceRub: readNum(row.getCell(5).value),
        amountRub: readNum(row.getCell(6).value),
        productNote: String(row.getCell(8).value || '').trim() || null
      })
    }
  }
  return items
}

const DIST_DIR = path.resolve(__dirname, '../dist')

// Running categorization jobs: taskId → { abort: AbortController, sseClients: Set }
const runningJobs = new Map()

const HOST = process.env.HOST || '0.0.0.0'
const PORT = Number(process.env.PORT || 8788)
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim()
const ADMIN_TOKEN = String(process.env.API_ADMIN_TOKEN || '').trim()
const CORS_ORIGIN = String(process.env.CORS_ORIGIN || '*').trim() || '*'
const NOTIFICATIONS_ENABLED = parseBool(process.env.NOTIFICATIONS_ENABLED, true)
const NOTIFICATIONS_DRY_RUN = parseBool(process.env.NOTIFICATIONS_DRY_RUN, true)
const NOTIFICATIONS_BATCH_SIZE = Math.max(1, Math.min(Number(process.env.NOTIFICATIONS_BATCH_SIZE || 20), 200))
const NOTIFICATIONS_TICK_MS = Math.max(1000, Math.min(Number(process.env.NOTIFICATIONS_TICK_MS || 10_000), 60_000))
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim()
const TELEGRAM_MANAGER_CHAT_IDS = parseChatIdList(process.env.TELEGRAM_MANAGER_CHAT_IDS)
const TELEGRAM_ADMIN_CHAT_IDS = parseChatIdList(process.env.TELEGRAM_ADMIN_CHAT_IDS)
const TELEGRAM_WORK_CHAT_IDS = parseChatIdList(process.env.TELEGRAM_WORK_CHAT_IDS || process.env.TELEGRAM_WORK_CHAT_ID)

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required')
  process.exit(1)
}

const pool = new Pool({ connectionString: DATABASE_URL })
const sseClients = new Set()
const MINIAPP_DIR = path.resolve(__dirname, 'miniapp')
const MINIAPP_FILES = {
  'index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  'styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  'app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }
}

const ORDER_STATUS = {
  RESERVED: 'reserved',
  AWAITING_PAYMENT: 'awaiting_payment',
  PAYMENT_PROOF_SENT: 'payment_proof_sent',
  PAID_CONFIRMED: 'paid_confirmed',
  CANCELLED_BY_CLIENT: 'cancelled_by_client',
  CANCELLED_BY_MANAGER: 'cancelled_by_manager',
  EXPIRED: 'expired'
}

const CANCELLABLE_STATUSES = new Set([
  ORDER_STATUS.RESERVED,
  ORDER_STATUS.AWAITING_PAYMENT,
  ORDER_STATUS.PAYMENT_PROOF_SENT
])

const notificationsRuntime = {
  started: false,
  intervalMs: NOTIFICATIONS_TICK_MS,
  inTick: false,
  tickCount: 0,
  lastTickStartedAt: null,
  lastTickFinishedAt: null,
  lastDurationMs: null,
  lastResult: null,
  lastError: null,
  lastErrorAt: null,
  stoppedAt: null
}

const autoCancelRuntime = {
  started: false,
  inTick: false,
  tickCount: 0,
  lastTickAt: null,
  lastRunMskDate: null,
  lastResult: null,
  lastError: null,
  lastErrorAt: null,
  stoppedAt: null
}

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function round2(value) {
  return Math.round(toNumber(value) * 100) / 100
}

function round6(value) {
  return Math.round(toNumber(value) * 1_000_000) / 1_000_000
}

function parseBool(value, defaultValue = false) {
  if (value == null) return defaultValue
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return defaultValue
}

function parseChatIdList(value) {
  if (!value) return []
  if (Array.isArray(value)) {
    return [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))]
  }
  return [...new Set(String(value)
    .split(/[,\n; ]+/)
    .map((v) => v.trim())
    .filter(Boolean))]
}

function parseIntOrNull(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isInteger(n) ? n : null
}

function parsePositiveInt(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) return null
  return n
}

function normalizeTelegramUserId(value) {
  const text = String(value || '').trim()
  if (!text) throw new Error('telegramUserId is required')
  return text
}

function normalizeInn(value) {
  const inn = String(value || '').replace(/\D/g, '')
  if (!/^\d{10}$|^\d{12}$/.test(inn)) {
    throw new Error('company inn must contain 10 or 12 digits')
  }
  return inn
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-crm-admin-token, Authorization',
    ...extra
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, corsHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }))
  res.end(body)
}

function sendError(res, statusCode, error, code = 'API_ERROR') {
  sendJson(res, statusCode, { success: false, error: String(error || 'Unknown error'), code })
}

function sendBuffer(res, statusCode, contentType, data, extra = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'utf8')
  res.writeHead(statusCode, corsHeaders({
    'Content-Type': contentType,
    'Content-Length': buf.length,
    ...extra
  }))
  res.end(buf)
}

function classifyError(err) {
  const message = String(err?.message || err || 'Internal error')
  const lower = message.toLowerCase()
  if (lower.includes('not found') || lower.includes('не найден')) return { status: 404, code: 'NOT_FOUND', message }
  if (lower.includes('required') || lower.includes('must') || lower.includes('invalid') || lower.includes('должен')) {
    return { status: 400, code: 'VALIDATION_ERROR', message }
  }
  if (lower.includes('insufficient') || lower.includes('cannot') || lower.includes('belongs to') || lower.includes('already exists')) {
    return { status: 409, code: 'CONFLICT', message }
  }
  return { status: 500, code: 'INTERNAL_ERROR', message }
}

function getRequestToken(req) {
  const x = req.headers['x-crm-admin-token']
  if (x) return String(Array.isArray(x) ? x[0] : x).trim()
  const auth = String(req.headers.authorization || '').trim()
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  // Support ?token= query param for browser-native requests (file downloads, SSE)
  try {
    const urlObj = new URL(req.url, 'http://localhost')
    const t = urlObj.searchParams.get('token')
    if (t) return String(t).trim()
  } catch { /* ignore */ }
  return ''
}

function assertAdmin(req) {
  if (!ADMIN_TOKEN) return
  if (getRequestToken(req) !== ADMIN_TOKEN) throw Object.assign(new Error('Unauthorized admin API token'), { statusCode: 401, code: 'UNAUTHORIZED' })
}

function readJsonBody(req) {
  const MAX_JSON_BODY = 1 * 1024 * 1024 // 1 MB
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_JSON_BODY) {
        req.destroy()
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413, code: 'BODY_TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return }
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : {})
      } catch (err) {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

async function withTx(fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      inn TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      is_active BOOLEAN NOT NULL DEFAULT TRUE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_suppliers_inn_active ON suppliers(inn) WHERE is_active = TRUE;

    CREATE TABLE IF NOT EXISTS catalog_items (
      id BIGSERIAL PRIMARY KEY,
      supplier_id BIGINT NOT NULL REFERENCES suppliers(id),
      source_job_id BIGINT,
      source_sheet_name TEXT,
      source_row_number INTEGER,
      category_name TEXT NOT NULL,
      product_name TEXT NOT NULL,
      product_code TEXT,
      unit TEXT,
      qty_total NUMERIC(18,6) NOT NULL DEFAULT 0,
      qty_available NUMERIC(18,6) NOT NULL DEFAULT 0,
      amount_rub NUMERIC(18,2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_catalog_supplier ON catalog_items(supplier_id);

    CREATE TABLE IF NOT EXISTS customers (
      id BIGSERIAL PRIMARY KEY,
      telegram_user_id TEXT NOT NULL UNIQUE,
      telegram_username TEXT,
      telegram_chat_id TEXT,
      full_name TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS customer_companies (
      id BIGSERIAL PRIMARY KEY,
      customer_id BIGINT NOT NULL REFERENCES customers(id),
      company_name TEXT NOT NULL,
      inn TEXT NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(customer_id, inn)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      order_code TEXT UNIQUE,
      source TEXT NOT NULL DEFAULT 'telegram',
      supplier_id BIGINT NOT NULL REFERENCES suppliers(id),
      customer_id BIGINT NOT NULL REFERENCES customers(id),
      customer_company_id BIGINT NOT NULL REFERENCES customer_companies(id),
      status TEXT NOT NULL DEFAULT 'reserved',
      total_qty NUMERIC(18,6) NOT NULL DEFAULT 0,
      total_amount_rub NUMERIC(18,2) NOT NULL DEFAULT 0,
      payment_due_at TIMESTAMPTZ,
      reserved_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      manager_confirmed_at TIMESTAMPTZ,
      payment_proof_sent_at TIMESTAMPTZ,
      paid_confirmed_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
      cancel_reason TEXT,
      customer_full_name_snapshot TEXT,
      company_name_snapshot TEXT,
      company_inn_snapshot TEXT,
      telegram_user_id_snapshot TEXT,
      telegram_username_snapshot TEXT,
      manager_user_label TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS order_items (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      catalog_item_id BIGINT NOT NULL REFERENCES catalog_items(id),
      qty NUMERIC(18,6) NOT NULL,
      amount_rub NUMERIC(18,2) NOT NULL DEFAULT 0,
      unit_price_rub NUMERIC(18,6),
      category_name_snapshot TEXT,
      product_name_snapshot TEXT NOT NULL,
      product_code_snapshot TEXT,
      unit_snapshot TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS inventory_reservations (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      order_item_id BIGINT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
      catalog_item_id BIGINT NOT NULL REFERENCES catalog_items(id),
      supplier_id BIGINT NOT NULL REFERENCES suppliers(id),
      reserved_qty NUMERIC(18,6) NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      released_at TIMESTAMPTZ,
      release_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS payments (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'not_started',
      proof_comment TEXT,
      proof_reference TEXT,
      proof_sent_at TIMESTAMPTZ,
      confirmed_at TIMESTAMPTZ,
      confirmed_by_label TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS notification_outbox (
      id BIGSERIAL PRIMARY KEY,
      channel TEXT NOT NULL,
      audience_type TEXT NOT NULL,
      event_type TEXT NOT NULL,
      supplier_id BIGINT REFERENCES suppliers(id),
      payload_json JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      sent_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS catalog_refresh_log (
      id BIGSERIAL PRIMARY KEY,
      supplier_id BIGINT NOT NULL REFERENCES suppliers(id),
      source_job_id BIGINT,
      deleted_items_count INTEGER NOT NULL DEFAULT 0,
      inserted_items_count INTEGER NOT NULL DEFAULT 0,
      total_qty NUMERIC(18,6) NOT NULL DEFAULT 0,
      total_amount_rub NUMERIC(18,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id BIGINT,
      action TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      details_json JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS notification_sent_dedup (
      order_id BIGINT NOT NULL,
      event_type TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (order_id, event_type, chat_id)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id BIGSERIAL PRIMARY KEY,
      supplier_id BIGINT REFERENCES suppliers(id),
      original_filename TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      total_products INTEGER NOT NULL DEFAULT 0,
      categorized_products INTEGER NOT NULL DEFAULT 0,
      cache_hits INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      category_summary_json JSONB,
      result_data BYTEA,
      original_data BYTEA,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_supplier ON jobs(supplier_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS category_cache (
      id BIGSERIAL PRIMARY KEY,
      supplier_id BIGINT REFERENCES suppliers(id),
      product_name_hash TEXT NOT NULL,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      source TEXT NOT NULL DEFAULT 'api',
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(supplier_id, product_name_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_category_cache_lookup ON category_cache(supplier_id, product_name_hash);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `)

  // Add unit_price_rub if missing (migration for existing deployments)
  await pool.query(`
    ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS unit_price_rub NUMERIC(18,6) NOT NULL DEFAULT 0
  `).catch(() => {})

  // Add product_note if missing (migration for existing deployments)
  await pool.query(`
    ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS product_note TEXT
  `).catch(() => {})

  // Add updated_at to notification_outbox + index for claim query
  await pool.query(`
    ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  `).catch(() => {})
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_outbox_status_id ON notification_outbox(status, id)
  `).catch(() => {})

  // Populate supplier INNs and fix names
  const supplierUpdates = [
    { name: 'БелОпт', inn: '6732064282', matchName: 'Белопт' },
    { name: 'Логистик Групп', inn: '9718055002', matchName: 'ЛГ' },
    { name: 'Мульсан', inn: '9723095635', matchName: 'Мульсан' },
    { name: 'Рекавери', inn: '9724149523', matchName: 'Рекавери' },
    { name: 'Фаворит Групп', inn: '7727403703', matchName: 'ФГ' },
    { name: 'Элиттрейд', inn: '6732138350', matchName: 'Элиттрейд' }
  ]
  for (const u of supplierUpdates) {
    await pool.query(`
      UPDATE suppliers SET name = $1, inn = $2 WHERE LOWER(name) = LOWER($3) AND is_active = TRUE AND (inn IS NULL OR inn = '')
    `, [u.name, u.inn, u.matchName]).catch(() => {})
  }
  // Add МОСКА supplier if not exists
  await pool.query(`
    INSERT INTO suppliers (name, inn) VALUES ('МОСКА', '7715974999')
    ON CONFLICT DO NOTHING
  `).catch(() => {})
}

async function listSuppliers() {
  const res = await pool.query(`SELECT id, name, inn, is_active, created_at FROM suppliers WHERE is_active = TRUE ORDER BY name ASC`)
  return res.rows
}

function normalizeSupplierName(value) {
  const name = String(value || '').trim()
  if (!name) throw new Error('supplier name is required')
  return name
}

function normalizeSupplierInn(value) {
  const inn = String(value || '').trim()
  if (!inn) return null  // INN is optional
  if (!/^\d{10}$|^\d{12}$/.test(inn)) {
    throw new Error('supplier inn must contain 10 or 12 digits')
  }
  return inn
}

async function createSupplier(payload = {}) {
  const name = normalizeSupplierName(payload.name)
  const inn = normalizeSupplierInn(payload.inn)

  if (inn) {
    const existing = await pool.query(`
      SELECT id FROM suppliers WHERE inn = $1 AND is_active = TRUE LIMIT 1
    `, [inn])
    if (existing.rowCount) throw new Error('supplier with this INN already exists')
  }

  const res = await pool.query(`
    INSERT INTO suppliers (name, inn, is_active)
    VALUES ($1, $2, TRUE)
    RETURNING id, name, inn, is_active, created_at
  `, [name, inn])
  return res.rows[0]
}

async function updateSupplier(supplierId, payload = {}) {
  const id = parsePositiveInt(supplierId)
  if (!id) throw new Error('supplierId is required')
  const name = normalizeSupplierName(payload.name)
  const inn = normalizeSupplierInn(payload.inn)

  if (inn) {
    const existing = await pool.query(`
      SELECT id FROM suppliers WHERE inn = $1 AND is_active = TRUE AND id <> $2 LIMIT 1
    `, [inn, id])
    if (existing.rowCount) throw new Error('supplier with this INN already exists')
  }

  const updated = await pool.query(`
    UPDATE suppliers
    SET name = $1,
        inn = $2,
        is_active = TRUE
    WHERE id = $3
    RETURNING id, name, inn, is_active, created_at
  `, [name, inn, id])
  if (!updated.rowCount) throw new Error('supplier not found')
  return updated.rows[0]
}

async function deleteSupplier(supplierId) {
  const id = parsePositiveInt(supplierId)
  if (!id) throw new Error('supplierId is required')
  const updated = await pool.query(`
    UPDATE suppliers
    SET is_active = FALSE
    WHERE id = $1
    RETURNING id, name, inn, is_active, created_at
  `, [id])
  if (!updated.rowCount) throw new Error('supplier not found')
  return updated.rows[0]
}

async function listCatalog(filters = {}) {
  const where = [`ci.status = 'active'`]
  const args = []
  let i = 1
  if (filters.supplierId) {
    where.push(`ci.supplier_id = $${i++}`)
    args.push(Number(filters.supplierId))
  }
  if (filters.onlyAvailable !== false) where.push('ci.qty_available > 0')
  if (filters.categoryName) {
    where.push(`ci.category_name = $${i++}`)
    args.push(String(filters.categoryName).trim())
  }
  if (filters.search) {
    where.push(`(ci.product_name ILIKE $${i} OR COALESCE(ci.product_code, '') ILIKE $${i + 1})`)
    const q = `%${String(filters.search).trim()}%`
    args.push(q, q)
    i += 2
  }
  const limit = Math.max(1, Math.min(Number(filters.limit) || 500, 2000))
  const sql = `SELECT ci.*, s.name AS supplier_name FROM catalog_items ci JOIN suppliers s ON s.id = ci.supplier_id WHERE ${where.join(' AND ')} ORDER BY ci.category_name ASC, ci.product_name ASC LIMIT ${limit}`
  const res = await pool.query(sql, args)
  return res.rows
}

async function listCatalogCategories(supplierId) {
  const where = [`ci.status = 'active'`, `ci.qty_available > 0`]
  const args = []
  if (supplierId) {
    where.push(`ci.supplier_id = $1`)
    args.push(Number(supplierId))
  }
  const sql = `SELECT DISTINCT ci.category_name FROM catalog_items ci WHERE ${where.join(' AND ')} ORDER BY ci.category_name ASC`
  const res = await pool.query(sql, args)
  return res.rows.map(r => r.category_name).filter(Boolean)
}

async function getCustomerProfile(telegramUserId) {
  const tg = normalizeTelegramUserId(telegramUserId)
  const customerRes = await pool.query(`SELECT * FROM customers WHERE telegram_user_id = $1 LIMIT 1`, [tg])
  if (!customerRes.rowCount) return null
  const customer = customerRes.rows[0]
  const companiesRes = await pool.query(`
    SELECT *
    FROM customer_companies
    WHERE customer_id = $1 AND is_active = TRUE
    ORDER BY is_default DESC, company_name ASC
  `, [customer.id])
  return { customer, companies: companiesRes.rows }
}

async function upsertCustomerProfile(payload = {}) {
  const telegramUserId = normalizeTelegramUserId(payload.telegramUserId)
  const fullName = String(payload.fullName || '').trim()
  if (!fullName) throw new Error('fullName is required')
  const telegramUsername = payload.telegramUsername != null ? String(payload.telegramUsername).trim() : null
  const telegramChatId = payload.telegramChatId != null ? String(payload.telegramChatId).trim() : null

  return withTx(async (client) => {
    const existing = await client.query(`SELECT * FROM customers WHERE telegram_user_id = $1 LIMIT 1`, [telegramUserId])
    let customer
    if (!existing.rowCount) {
      const ins = await client.query(`
        INSERT INTO customers (telegram_user_id, telegram_username, telegram_chat_id, full_name)
        VALUES ($1,$2,$3,$4)
        RETURNING *
      `, [telegramUserId, telegramUsername || null, telegramChatId || null, fullName])
      customer = ins.rows[0]
    } else {
      const prev = existing.rows[0]
      const upd = await client.query(`
        UPDATE customers
        SET telegram_username = $1,
            telegram_chat_id = COALESCE($2, telegram_chat_id),
            full_name = $3,
            is_active = TRUE,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
        RETURNING *
      `, [
        telegramUsername || prev.telegram_username || null,
        telegramChatId || null,
        fullName,
        prev.id
      ])
      customer = upd.rows[0]
    }

    if (payload.companyName && payload.companyInn) {
      const companyName = String(payload.companyName || '').trim()
      const companyInn = normalizeInn(payload.companyInn)
      const existingCompany = await client.query(`
        SELECT * FROM customer_companies WHERE customer_id = $1 AND inn = $2 LIMIT 1
      `, [customer.id, companyInn])
      let companyId
      if (!existingCompany.rowCount) {
        const ci = await client.query(`
          INSERT INTO customer_companies (customer_id, company_name, inn, is_default, is_active)
          VALUES ($1,$2,$3,TRUE,TRUE)
          RETURNING id
        `, [customer.id, companyName, companyInn])
        companyId = ci.rows[0].id
      } else {
        companyId = existingCompany.rows[0].id
        await client.query(`
          UPDATE customer_companies
          SET company_name = $1, is_default = TRUE, is_active = TRUE, updated_at = CURRENT_TIMESTAMP
          WHERE id = $2
        `, [companyName, companyId])
      }
      await client.query(`
        UPDATE customer_companies
        SET is_default = CASE WHEN id = $1 THEN TRUE ELSE FALSE END,
            updated_at = CURRENT_TIMESTAMP
        WHERE customer_id = $2 AND is_active = TRUE
      `, [companyId, customer.id])
    }

    const companies = await client.query(`
      SELECT * FROM customer_companies
      WHERE customer_id = $1 AND is_active = TRUE
      ORDER BY is_default DESC, company_name ASC
    `, [customer.id])

    return { customer, companies: companies.rows }
  })
}

async function listCustomers(filters = {}) {
  const where = ['c.is_active = TRUE']
  const args = []
  let i = 1
  const search = String(filters.search || '').trim()
  if (search) {
    where.push(`(
      c.telegram_user_id ILIKE $${i}
      OR COALESCE(c.telegram_username, '') ILIKE $${i}
      OR COALESCE(c.full_name, '') ILIKE $${i}
      OR EXISTS (
        SELECT 1
        FROM customer_companies cc2
        WHERE cc2.customer_id = c.id
          AND cc2.is_active = TRUE
          AND (cc2.company_name ILIKE $${i} OR cc2.inn ILIKE $${i})
      )
    )`)
    args.push(`%${search}%`)
    i += 1
  }
  if (filters.supplierId) {
    where.push(`EXISTS (SELECT 1 FROM orders o2 WHERE o2.customer_id = c.id AND o2.supplier_id = $${i})`)
    args.push(Number(filters.supplierId))
    i += 1
  }
  const limit = Math.max(1, Math.min(Number(filters.limit) || 300, 2000))
  const sql = `
    SELECT
      c.id,
      c.telegram_user_id,
      c.telegram_username,
      c.telegram_chat_id,
      c.full_name,
      c.created_at,
      c.updated_at,
      cc.company_name AS default_company_name,
      cc.inn AS default_company_inn,
      COALESCE(stats.orders_total, 0) AS orders_total,
      stats.last_order_at
    FROM customers c
    LEFT JOIN customer_companies cc ON cc.id = (
      SELECT cc1.id
      FROM customer_companies cc1
      WHERE cc1.customer_id = c.id AND cc1.is_active = TRUE
      ORDER BY cc1.is_default DESC, cc1.id ASC
      LIMIT 1
    )
    LEFT JOIN (
      SELECT customer_id, COUNT(*)::int AS orders_total, MAX(created_at) AS last_order_at
      FROM orders
      GROUP BY customer_id
    ) stats ON stats.customer_id = c.id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY c.updated_at DESC, c.id DESC
    LIMIT ${limit}
  `
  const res = await pool.query(sql, args)
  return res.rows
}

async function getOrderDetail(orderId, dbClient = pool) {
  const orderRes = await dbClient.query(`
    SELECT
      o.*,
      s.name AS supplier_name,
      s.inn AS supplier_inn,
      c.telegram_user_id,
      c.telegram_username,
      c.telegram_chat_id
    FROM orders o
    JOIN suppliers s ON s.id = o.supplier_id
    JOIN customers c ON c.id = o.customer_id
    WHERE o.id = $1
  `, [orderId])
  if (!orderRes.rowCount) return null
  const order = orderRes.rows[0]
  const itemsRes = await dbClient.query(`
    SELECT
      oi.*,
      r.status AS reservation_status,
      r.reserved_qty,
      r.released_at,
      r.release_reason,
      ci.source_row_number,
      ci.source_sheet_name,
      ci.product_note
    FROM order_items oi
    LEFT JOIN inventory_reservations r ON r.order_item_id = oi.id
    LEFT JOIN catalog_items ci ON ci.id = oi.catalog_item_id
    WHERE oi.order_id = $1
    ORDER BY ci.source_row_number NULLS LAST, oi.id
  `, [orderId])
  return { ...order, items: itemsRes.rows }
}

async function listOrders(filters = {}) {
  const where = []
  const args = []
  let i = 1
  if (filters.status) {
    where.push(`o.status = $${i++}`)
    args.push(String(filters.status))
  }
  if (filters.supplierId) {
    where.push(`o.supplier_id = $${i++}`)
    args.push(Number(filters.supplierId))
  }
  if (filters.telegramUserId) {
    where.push(`o.telegram_user_id_snapshot = $${i++}`)
    args.push(String(filters.telegramUserId))
  }
  const limit = Math.max(1, Math.min(Number(filters.limit) || 100, 500))
  const sql = `
    SELECT
      o.id,
      o.order_code,
      o.status,
      o.supplier_id,
      s.name AS supplier_name,
      o.total_qty,
      o.total_amount_rub,
      o.payment_due_at,
      o.created_at,
      o.updated_at,
      o.customer_id,
      o.customer_full_name_snapshot,
      o.company_name_snapshot,
      o.company_inn_snapshot,
      o.telegram_user_id_snapshot,
      o.telegram_username_snapshot
    FROM orders o
    JOIN suppliers s ON s.id = o.supplier_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY o.id DESC
    LIMIT ${limit}
  `
  const res = await pool.query(sql, args)
  return res.rows
}

async function outboxStats() {
  const res = await pool.query(`SELECT status, COUNT(*)::int AS cnt FROM notification_outbox GROUP BY status`)
  const byStatus = {}
  for (const row of res.rows) byStatus[row.status] = Number(row.cnt)
  return {
    pending: byStatus.pending || 0,
    processing: byStatus.processing || 0,
    error: byStatus.error || 0,
    sent: byStatus.sent || 0,
    byStatus
  }
}

async function listOutbox(filters = {}) {
  const where = []
  const args = []
  let i = 1
  if (filters.status && filters.status !== 'all') {
    where.push(`status = $${i++}`)
    args.push(String(filters.status))
  }
  if (filters.eventType) {
    where.push(`event_type = $${i++}`)
    args.push(String(filters.eventType))
  }
  if (filters.audienceType) {
    where.push(`audience_type = $${i++}`)
    args.push(String(filters.audienceType))
  }
  if (filters.supplierId) {
    where.push(`supplier_id = $${i++}`)
    args.push(Number(filters.supplierId))
  }
  const limit = Math.max(1, Math.min(Number(filters.limit) || 200, 1000))
  const sql = `
    SELECT
      id,
      channel,
      audience_type,
      event_type,
      supplier_id,
      payload_json,
      status,
      error_message,
      created_at,
      sent_at
    FROM notification_outbox
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id DESC
    LIMIT ${limit}
  `
  const res = await pool.query(sql, args)
  return res.rows.map((row) => ({ ...row, payload_json: row.payload_json ? JSON.stringify(row.payload_json) : null }))
}

function getNotificationsConfig() {
  return {
    enabled: NOTIFICATIONS_ENABLED,
    dryRun: NOTIFICATIONS_DRY_RUN,
    botToken: TELEGRAM_BOT_TOKEN,
    managerChatIds: TELEGRAM_MANAGER_CHAT_IDS,
    adminChatIds: TELEGRAM_ADMIN_CHAT_IDS,
    workChatIds: TELEGRAM_WORK_CHAT_IDS,
    batchSize: NOTIFICATIONS_BATCH_SIZE
  }
}

function formatMoney(value) {
  return `${Number(value || 0).toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })} ₽`
}

function formatQty(value) {
  return Number(value || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })
}

function formatNotificationText(row, payload) {
  const eventType = row.event_type
  const supplier = payload.supplierName ? `Поставщик: ${payload.supplierName}${payload.supplierInn ? `, ИНН ${payload.supplierInn}` : ''}` : ''
  const orderLine = payload.orderCode || payload.orderId ? `Заказ: ${payload.orderCode || `#${payload.orderId}`}` : ''
  const clientLine = payload.customerName || payload.telegramUserId
    ? `Клиент: ${payload.customerName || '—'}${payload.telegramUsername ? ` (@${payload.telegramUsername})` : payload.telegramUserId ? ` (${payload.telegramUserId})` : ''}`
    : ''
  const companyLine = payload.companyName || payload.companyInn
    ? `Компания: ${payload.companyName || '—'}${payload.companyInn ? `, ИНН ${payload.companyInn}` : ''}`
    : ''
  const totalLine = (payload.totalQty != null || payload.totalAmountRub != null)
    ? `Состав: ${formatQty(payload.totalQty)} шт. · ${formatMoney(payload.totalAmountRub)}`
    : ''

  const lines = []

  if (eventType === 'custom_broadcast') {
    return payload.text || ''
  }

  if (eventType === 'supplier_catalog_updated') {
    lines.push('Каталог обновлен')
    if (payload.supplierName || payload.supplierId) {
      lines.push(`Поставщик: ${payload.supplierName || `#${payload.supplierId}`}`)
    }
    if (payload.itemsCount != null) lines.push(`Товаров: ${payload.itemsCount}`)
    if (payload.totalQty != null) lines.push(`Общее кол-во: ${formatQty(payload.totalQty)}`)
    if (payload.totalAmountRub != null) lines.push(`Сумма: ${formatMoney(payload.totalAmountRub)}`)
    return lines.join('\n')
  }

  const titleMap = {
    reserve_created: 'Новый резерв',
    order_cancelled: 'Заказ отменен',
    order_confirmed_awaiting_payment: 'Заказ подтвержден менеджером',
    payment_proof_sent: 'Клиент отправил подтверждение оплаты',
    payment_confirmed: 'Оплата подтверждена',
    payment_expired: 'Срок оплаты истек'
  }
  lines.push(titleMap[eventType] || `Событие: ${eventType}`)
  if (orderLine) lines.push(orderLine)
  if (supplier) lines.push(supplier)
  if (clientLine) lines.push(clientLine)
  if (companyLine) lines.push(companyLine)
  if (totalLine) lines.push(totalLine)
  if (payload.status) lines.push(`Статус: ${payload.status}`)
  if (payload.paymentDueAtMsk) lines.push(`Оплатить до: ${payload.paymentDueAtMsk}`)
  if (payload.cancelReason) lines.push(`Причина: ${payload.cancelReason}`)
  if (payload.proofReference) lines.push(`Подтверждение: ${payload.proofReference}`)
  if (payload.proofComment) lines.push(`Комментарий: ${payload.proofComment}`)
  if (eventType === 'order_confirmed_awaiting_payment' && row.audience_type === 'customer_dm') {
    lines.push('\nОПЛАТИТЕ ЗАКАЗ ПО СЧЁТУ ДО 18:00! ПОСЛЕ ВАША ЗАЯВКА БУДЕТ НЕАКТИВНА!')
  }
  return lines.filter(Boolean).join('\n')
}

async function resolveRecipients(row, payload, config) {
  switch (row.audience_type) {
    case 'manager_dm':
      return config.managerChatIds
    case 'admin_dm':
      return config.adminChatIds
    case 'work_chat':
      return config.workChatIds
    case 'customer_dm': {
      if (payload.telegramChatId) return [String(payload.telegramChatId)]
      if (payload.telegramUserId) {
        const customer = await pool.query(`
          SELECT telegram_chat_id
          FROM customers
          WHERE telegram_user_id = $1 AND is_active = TRUE
          LIMIT 1
        `, [String(payload.telegramUserId)])
        if (customer.rowCount && customer.rows[0].telegram_chat_id) {
          return [String(customer.rows[0].telegram_chat_id)]
        }
      }
      return []
    }
    case 'all_bot_users': {
      const rows = await pool.query(`
        SELECT telegram_chat_id
        FROM customers
        WHERE is_active = TRUE
          AND telegram_chat_id IS NOT NULL
          AND TRIM(telegram_chat_id) != ''
      `)
      return [...new Set(rows.rows.map((r) => String(r.telegram_chat_id).trim()).filter(Boolean))]
    }
    default:
      return []
  }
}

function telegramSendMessage(botToken, chatId, text) {
  return new Promise((resolve, reject) => {
    if (!botToken) {
      reject(new Error('Telegram bot token is not configured'))
      return
    }
    const payload = JSON.stringify({
      chat_id: String(chatId),
      text: String(text || ''),
      disable_web_page_preview: true
    })
    const req = https.request({
      hostname: 'api.telegram.org',
      port: 443,
      method: 'POST',
      path: `/bot${botToken}/sendMessage`,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 15_000
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        try {
          const data = body ? JSON.parse(body) : {}
          if (response.statusCode >= 200 && response.statusCode < 300 && data.ok) {
            resolve(data)
            return
          }
          reject(new Error(`Telegram API ${response.statusCode}: ${data.description || body || 'unknown error'}`))
        } catch {
          reject(new Error(`Telegram API invalid response (${response.statusCode})`))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('Telegram API timeout')))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

async function processNotificationOutbox(opts = {}) {
  const config = getNotificationsConfig()
  const batchSize = Math.max(1, Math.min(Number(opts.limit || config.batchSize || 20), 200))
  if (!config.enabled) {
    return {
      success: true,
      skipped: true,
      reason: 'disabled',
      config: { enabled: false, dryRun: config.dryRun }
    }
  }

  // Auto-reset stuck processing entries (older than 5 minutes)
  await pool.query(`
    UPDATE notification_outbox
    SET status = 'pending', error_message = 'auto-reset from stuck processing'
    WHERE status = 'processing'
      AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'
  `)

  const claim = await pool.query(`
    WITH to_claim AS (
      SELECT id
      FROM notification_outbox
      WHERE status = 'pending'
      ORDER BY id ASC
      LIMIT $1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE notification_outbox n
    SET status = 'processing',
        error_message = NULL,
        updated_at = CURRENT_TIMESTAMP
    FROM to_claim c
    WHERE n.id = c.id
    RETURNING n.*
  `, [batchSize])

  const rows = claim.rows
  let processed = 0
  let sent = 0
  let errors = 0
  let skippedNoRecipients = 0
  let sentMessages = 0
  const items = []

  for (const row of rows) {
    processed += 1
    try {
      const payload = row.payload_json && typeof row.payload_json === 'object'
        ? row.payload_json
        : row.payload_json
          ? JSON.parse(row.payload_json)
          : {}
      const allRecipients = await resolveRecipients(row, payload, config)

      // DB-level dedup: один chat_id получает не более одного сообщения на (orderId, eventType)
      let recipients = allRecipients
      if (payload.orderId) {
        const dedupResults = []
        for (const chatId of allRecipients) {
          const ins = await pool.query(`
            INSERT INTO notification_sent_dedup (order_id, event_type, chat_id)
            VALUES ($1, $2, $3)
            ON CONFLICT DO NOTHING
          `, [payload.orderId, row.event_type, String(chatId)])
          if (ins.rowCount > 0) dedupResults.push(chatId)
        }
        recipients = dedupResults
      }
      const text = formatNotificationText(row, payload)

      if (!recipients.length) {
        await pool.query(`
          UPDATE notification_outbox
          SET status = 'sent', error_message = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = $1
        `, [row.id])
        sent += 1
        skippedNoRecipients += 1
        items.push({ id: row.id, status: 'sent', recipients: 0, note: 'no_recipients' })
        continue
      }

      if (config.dryRun || opts.dryRun === true) {
        sentMessages += recipients.length
        await pool.query(`
          UPDATE notification_outbox
          SET status = 'sent', error_message = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = $1
        `, [row.id])
        sent += 1
        items.push({ id: row.id, status: 'sent', recipients: recipients.length, dryRun: true })
        continue
      }

      if (!config.botToken) {
        throw new Error('telegram bot token is not configured')
      }

      const sendErrors = []
      for (const chatId of recipients) {
        try {
          await telegramSendMessage(config.botToken, chatId, text)
          sentMessages += 1
        } catch (sendErr) {
          sendErrors.push(`${chatId}: ${String(sendErr.message || sendErr).slice(0, 200)}`)
        }
      }

      if (sendErrors.length === recipients.length) {
        throw new Error(`all recipients failed: ${sendErrors.join('; ')}`)
      }

      const errorNote = sendErrors.length ? sendErrors.join('; ').slice(0, 1000) : null
      await pool.query(`
        UPDATE notification_outbox
        SET status = 'sent', error_message = $2, sent_at = CURRENT_TIMESTAMP
        WHERE id = $1
      `, [row.id, errorNote])
      sent += 1
      items.push({ id: row.id, status: 'sent', recipients: recipients.length, failedRecipients: sendErrors.length })
    } catch (err) {
      const message = String(err.message || err).slice(0, 1000)
      await pool.query(`
        UPDATE notification_outbox
        SET status = 'error', error_message = $1, sent_at = NULL
        WHERE id = $2
      `, [message, row.id])
      errors += 1
      items.push({ id: row.id, status: 'error', error: message })
    }
  }

  return {
    success: true,
    skipped: false,
    config: { enabled: config.enabled, dryRun: config.dryRun },
    fetched: rows.length,
    processed,
    sent,
    errors,
    skippedNoRecipients,
    sentMessages,
    items
  }
}

async function retryNotificationOutbox(opts = {}) {
  const ids = Array.isArray(opts.ids)
    ? [...new Set(opts.ids.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))]
    : []

  const allowedStatuses = []
  if (opts.status && opts.status !== 'all') {
    allowedStatuses.push(String(opts.status))
  } else if (opts.resetProcessing === true) {
    allowedStatuses.push('processing')
  } else {
    allowedStatuses.push('error')
  }

  if (!allowedStatuses.length) {
    return { success: true, updated: 0, ids: [] }
  }

  if (ids.length > 0) {
    const result = await pool.query(`
      UPDATE notification_outbox
      SET status = 'pending',
          error_message = NULL,
          sent_at = NULL
      WHERE id = ANY($1::bigint[])
        AND status = ANY($2::text[])
    `, [ids, allowedStatuses])
    return { success: true, updated: result.rowCount || 0, ids }
  }

  const limit = Math.max(1, Math.min(Number(opts.limit) || 100, 2000))
  const candidates = await pool.query(`
    SELECT id
    FROM notification_outbox
    WHERE status = ANY($1::text[])
    ORDER BY id ASC
    LIMIT $2
  `, [allowedStatuses, limit])

  const targetIds = candidates.rows.map((row) => Number(row.id))
  if (!targetIds.length) {
    return { success: true, updated: 0, ids: [] }
  }

  const result = await pool.query(`
    UPDATE notification_outbox
    SET status = 'pending',
        error_message = NULL,
        sent_at = NULL
    WHERE id = ANY($1::bigint[])
      AND status = ANY($2::text[])
  `, [targetIds, allowedStatuses])

  return { success: true, updated: result.rowCount || 0, ids: targetIds }
}

async function getNotificationWorkerStatus() {
  const config = getNotificationsConfig()
  const stats = await outboxStats()
  return {
    success: true,
    stats,
    config: {
      enabled: config.enabled,
      dryRun: config.dryRun,
      hasToken: !!config.botToken,
      managerChatIds: config.managerChatIds.length,
      adminChatIds: config.adminChatIds.length,
      workChatIds: config.workChatIds.length,
      batchSize: config.batchSize
    },
    runtime: {
      ...notificationsRuntime,
      lastResult: notificationsRuntime.lastResult
        ? { ...notificationsRuntime.lastResult }
        : null
    }
  }
}

function buildOrderPayload(order, extra = {}) {
  return {
    orderId: order.id,
    orderCode: order.order_code,
    status: order.status,
    supplierId: order.supplier_id,
    supplierName: order.supplier_name || null,
    supplierInn: order.supplier_inn || null,
    customerId: order.customer_id,
    telegramUserId: order.telegram_user_id_snapshot || order.telegram_user_id || null,
    telegramUsername: order.telegram_username_snapshot || order.telegram_username || null,
    telegramChatId: order.telegram_chat_id || null,
    customerName: order.customer_full_name_snapshot || null,
    companyName: order.company_name_snapshot || null,
    companyInn: order.company_inn_snapshot || null,
    totalQty: toNumber(order.total_qty),
    totalAmountRub: toNumber(order.total_amount_rub),
    paymentDueAt: order.payment_due_at || null,
    paymentDueAtMsk: order.payment_due_at ? `${formatMoscowDateTime(new Date(order.payment_due_at))} MSK` : null,
    ...extra
  }
}

async function enqueueOrderEvent(client, eventType, order, extra = {}) {
  const payload = buildOrderPayload(order, extra)
  for (const audienceType of ['customer_dm', 'manager_dm', 'admin_dm', 'work_chat']) {
    await client.query(`
      INSERT INTO notification_outbox (channel, audience_type, event_type, supplier_id, payload_json, status)
      VALUES ('telegram', $1, $2, $3, $4::jsonb, 'pending')
    `, [audienceType, eventType, order.supplier_id, JSON.stringify(payload)])
  }
}

async function ensureCustomerAndCompany(client, payload = {}) {
  const telegramUserId = normalizeTelegramUserId(payload.telegramUserId)
  const fullName = String(payload.fullName || payload.customerFullName || '').trim()
  if (!fullName) throw new Error('fullName is required')
  const telegramUsername = payload.telegramUsername != null ? String(payload.telegramUsername).trim() : null
  const telegramChatId = payload.telegramChatId != null ? String(payload.telegramChatId).trim() : null

  const existing = await client.query(`SELECT * FROM customers WHERE telegram_user_id = $1 LIMIT 1`, [telegramUserId])
  let customer
  if (!existing.rowCount) {
    const ins = await client.query(`
      INSERT INTO customers (telegram_user_id, telegram_username, telegram_chat_id, full_name)
      VALUES ($1,$2,$3,$4)
      RETURNING *
    `, [telegramUserId, telegramUsername || null, telegramChatId || null, fullName])
    customer = ins.rows[0]
  } else {
    const prev = existing.rows[0]
    const upd = await client.query(`
      UPDATE customers
      SET telegram_username = $1,
          telegram_chat_id = COALESCE($2, telegram_chat_id),
          full_name = $3,
          is_active = TRUE,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
      RETURNING *
    `, [
      telegramUsername || prev.telegram_username || null,
      telegramChatId || null,
      fullName || prev.full_name || '',
      prev.id
    ])
    customer = upd.rows[0]
  }

  if (payload.companyName && payload.companyInn) {
    const companyName = String(payload.companyName || '').trim()
    const companyInn = normalizeInn(payload.companyInn)
    const existingCompany = await client.query(`SELECT * FROM customer_companies WHERE customer_id = $1 AND inn = $2 LIMIT 1`, [customer.id, companyInn])
    let companyId
    if (!existingCompany.rowCount) {
      const ci = await client.query(`
        INSERT INTO customer_companies (customer_id, company_name, inn, is_default, is_active)
        VALUES ($1,$2,$3,TRUE,TRUE)
        RETURNING id
      `, [customer.id, companyName, companyInn])
      companyId = ci.rows[0].id
    } else {
      companyId = existingCompany.rows[0].id
      await client.query(`
        UPDATE customer_companies
        SET company_name = $1, is_default = TRUE, is_active = TRUE, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
      `, [companyName, companyId])
    }
    await client.query(`
      UPDATE customer_companies
      SET is_default = CASE WHEN id = $1 THEN TRUE ELSE FALSE END,
          updated_at = CURRENT_TIMESTAMP
      WHERE customer_id = $2 AND is_active = TRUE
    `, [companyId, customer.id])
  }

  let company = null
  if (payload.companyId) {
    const byId = await client.query(`
      SELECT *
      FROM customer_companies
      WHERE id = $1 AND customer_id = $2 AND is_active = TRUE
      LIMIT 1
    `, [Number(payload.companyId), customer.id])
    company = byId.rows[0] || null
  }
  if (!company) {
    const list = await client.query(`
      SELECT *
      FROM customer_companies
      WHERE customer_id = $1 AND is_active = TRUE
      ORDER BY is_default DESC, id ASC
      LIMIT 1
    `, [customer.id])
    company = list.rows[0] || null
  }
  if (!company) throw new Error('customer company is required')
  return { customer, company }
}

async function createReservationOrder(payload = {}) {
  const requested = Array.isArray(payload.items) ? payload.items : []
  if (!requested.length) throw new Error('items is required')

  return withTx(async (client) => {
    const { customer, company } = await ensureCustomerAndCompany(client, payload)

    const itemMap = new Map()
    for (const raw of requested) {
      const catalogItemId = Number(raw.catalogItemId || raw.catalog_item_id || raw.id)
      const qty = Number(raw.qty)
      if (!Number.isInteger(catalogItemId) || catalogItemId <= 0) throw new Error('invalid catalogItemId')
      if (!Number.isFinite(qty) || qty <= 0) throw new Error('invalid qty')
      itemMap.set(catalogItemId, round6((itemMap.get(catalogItemId) || 0) + qty))
    }

    const itemIds = Array.from(itemMap.keys())
    const rows = await client.query(`
      SELECT *
      FROM catalog_items
      WHERE id = ANY($1::bigint[])
      FOR UPDATE
    `, [itemIds])
    if (rows.rows.length !== itemIds.length) throw new Error('some catalog items were not found')

    const byId = new Map(rows.rows.map((r) => [Number(r.id), r]))
    const supplierIds = [...new Set(rows.rows.map((r) => Number(r.supplier_id)))]
    if (supplierIds.length !== 1) throw new Error('one order can contain items only from one supplier')
    const supplierId = supplierIds[0]
    if (payload.supplierId && Number(payload.supplierId) !== supplierId) throw new Error('supplier mismatch')

    const lines = []
    let totalQty = 0
    let totalAmountRub = 0

    for (const [catalogItemId, qty] of itemMap.entries()) {
      const item = byId.get(catalogItemId)
      if (String(item.status) !== 'active') throw new Error(`item \"${item.product_name}\" is not active`)
      if (toNumber(item.qty_available) < qty) throw new Error(`insufficient qty for \"${item.product_name}\"`)
      const unitPrice = toNumber(item.qty_total) > 0 ? toNumber(item.amount_rub) / toNumber(item.qty_total) : 0
      const lineAmount = round2(unitPrice * qty)
      lines.push({ item, qty, lineAmount, unitPrice })
      totalQty = round6(totalQty + qty)
      totalAmountRub = round2(totalAmountRub + lineAmount)
    }

    const orderIns = await client.query(`
      INSERT INTO orders (
        source,
        supplier_id,
        customer_id,
        customer_company_id,
        status,
        total_qty,
        total_amount_rub,
        customer_full_name_snapshot,
        company_name_snapshot,
        company_inn_snapshot,
        telegram_user_id_snapshot,
        telegram_username_snapshot
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING id
    `, [
      payload.source || 'telegram',
      supplierId,
      customer.id,
      company.id,
      ORDER_STATUS.RESERVED,
      totalQty,
      totalAmountRub,
      customer.full_name,
      company.company_name,
      company.inn,
      customer.telegram_user_id,
      customer.telegram_username || null
    ])
    const orderId = Number(orderIns.rows[0].id)
    const orderCode = `ORD-${String(orderId).padStart(6, '0')}`
    await client.query(`UPDATE orders SET order_code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [orderCode, orderId])

    for (const line of lines) {
      const oi = await client.query(`
        INSERT INTO order_items (
          order_id, catalog_item_id, qty, amount_rub, unit_price_rub,
          category_name_snapshot, product_name_snapshot, product_code_snapshot, unit_snapshot
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING id
      `, [
        orderId,
        line.item.id,
        line.qty,
        line.lineAmount,
        round6(line.unitPrice),
        line.item.category_name,
        line.item.product_name,
        line.item.product_code || null,
        line.item.unit || null
      ])
      const orderItemId = Number(oi.rows[0].id)
      const upd = await client.query(`
        UPDATE catalog_items
        SET qty_available = qty_available - $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2 AND qty_available >= $1
      `, [line.qty, line.item.id])
      if (upd.rowCount !== 1) throw new Error(`failed to reserve \"${line.item.product_name}\"`)
      await client.query(`
        INSERT INTO inventory_reservations (order_id, order_item_id, catalog_item_id, supplier_id, reserved_qty, status)
        VALUES ($1,$2,$3,$4,$5,'active')
      `, [orderId, orderItemId, line.item.id, supplierId, line.qty])
    }

    await client.query(`
      INSERT INTO payments (order_id, status)
      VALUES ($1, 'reserved')
      ON CONFLICT(order_id) DO UPDATE SET status = 'reserved', updated_at = CURRENT_TIMESTAMP
    `, [orderId])

    const order = await getOrderDetail(orderId, client)
    await enqueueOrderEvent(client, 'reserve_created', order)
    return order
  })
}

function auditLog(client, entityType, entityId, action, actorType, actorId, details = null) {
  const sql = `INSERT INTO audit_log (entity_type, entity_id, action, actor_type, actor_id, details_json) VALUES ($1,$2,$3,$4,$5,$6)`
  const promise = client.query(sql, [entityType, entityId || null, action, actorType, actorId || null, details ? JSON.stringify(details) : null])
  return promise.catch(err => console.error('[audit_log] write failed:', err.message))
}

async function applyOrderCancellation(payload = {}) {
  const orderId = Number(payload.orderId)
  if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required')
  const nextStatus = payload.nextStatus || ORDER_STATUS.CANCELLED_BY_MANAGER
  const cancelReason = payload.cancelReason || null
  const notificationEventType = payload.notificationEventType || 'order_cancelled'

  return withTx(async (client) => {
    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (!orderRes.rowCount) throw new Error('order not found')
    const order = orderRes.rows[0]
    if (!CANCELLABLE_STATUSES.has(String(order.status))) {
      throw new Error(`order cannot be cancelled from status \"${order.status}\"`)
    }

    const reservations = await client.query(`
      SELECT *
      FROM inventory_reservations
      WHERE order_id = $1 AND status = 'active'
      FOR UPDATE
    `, [orderId])

    let releasedQty = 0
    for (const reservation of reservations.rows) {
      await client.query(`
        UPDATE catalog_items
        SET qty_available = qty_available + $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
      `, [reservation.reserved_qty, reservation.catalog_item_id])
      await client.query(`
        UPDATE inventory_reservations
        SET status = 'released', released_at = CURRENT_TIMESTAMP, release_reason = $1
        WHERE id = $2 AND status = 'active'
      `, [cancelReason || nextStatus, reservation.id])
      releasedQty = round6(releasedQty + toNumber(reservation.reserved_qty))
    }

    await client.query(`
      UPDATE orders
      SET status = $1,
          cancelled_at = CURRENT_TIMESTAMP,
          cancel_reason = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
    `, [nextStatus, cancelReason || null, orderId])

    await client.query(`
      UPDATE payments
      SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
      WHERE order_id = $1 AND status != 'paid_confirmed'
    `, [orderId])

    const orderRow = await getOrderDetail(orderId, client)
    await enqueueOrderEvent(client, notificationEventType, orderRow, { cancelReason: cancelReason || null })
    await auditLog(client, 'order', orderId, 'cancel', 'system', null, { nextStatus, cancelReason })

    return {
      order: orderRow,
      releasedQty,
      releasedItemsCount: reservations.rows.length
    }
  })
}

async function managerConfirmOrder(payload = {}) {
  const orderId = Number(payload.orderId)
  if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required')
  const now = payload.now ? new Date(payload.now) : new Date()
  const managerLabel = String(payload.managerUserLabel || payload.actorId || 'manager').trim() || 'manager'
  const due = computePaymentDueAtMoscowConfirmation(now)

  return withTx(async (client) => {
    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (!orderRes.rowCount) throw new Error('order not found')
    const order = orderRes.rows[0]
    if (String(order.status) !== ORDER_STATUS.RESERVED) throw new Error(`order cannot be confirmed from status \"${order.status}\"`)

    await client.query(`
      UPDATE orders
      SET status = $1,
          payment_due_at = $2,
          manager_confirmed_at = CURRENT_TIMESTAMP,
          manager_user_label = $3,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
    `, [ORDER_STATUS.AWAITING_PAYMENT, due.dueAtIso, managerLabel, orderId])

    await client.query(`
      INSERT INTO payments (order_id, status)
      VALUES ($1, 'awaiting_payment')
      ON CONFLICT(order_id) DO UPDATE
      SET status = 'awaiting_payment', updated_at = CURRENT_TIMESTAMP
    `, [orderId])

    const orderRow = await getOrderDetail(orderId, client)
    await enqueueOrderEvent(client, 'order_confirmed_awaiting_payment', orderRow, { managerLabel, paymentDueAtMsk: due.dueAtMskText })
    await auditLog(client, 'order', orderId, 'manager_confirm', 'manager', managerLabel, { dueAt: due.dueAtMskText })
    return { order: orderRow, dueAtIso: due.dueAtIso, dueAtMskText: due.dueAtMskText }
  })
}

async function markPaymentProofSent(payload = {}) {
  const orderId = Number(payload.orderId)
  if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required')
  const proofComment = payload.proofComment != null ? String(payload.proofComment).trim() : null
  const proofReference = payload.proofReference != null ? String(payload.proofReference).trim() : null

  return withTx(async (client) => {
    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (!orderRes.rowCount) throw new Error('order not found')
    const order = orderRes.rows[0]
    if (![ORDER_STATUS.AWAITING_PAYMENT, ORDER_STATUS.PAYMENT_PROOF_SENT].includes(String(order.status))) {
      throw new Error('payment proof cannot be sent from current status')
    }

    await client.query(`
      UPDATE orders
      SET status = $1, payment_proof_sent_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
    `, [ORDER_STATUS.PAYMENT_PROOF_SENT, orderId])

    await client.query(`
      INSERT INTO payments (order_id, status, proof_comment, proof_reference, proof_sent_at)
      VALUES ($1, 'payment_proof_sent', $2, $3, CURRENT_TIMESTAMP)
      ON CONFLICT(order_id) DO UPDATE
      SET status = 'payment_proof_sent',
          proof_comment = $2,
          proof_reference = $3,
          proof_sent_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
    `, [orderId, proofComment || null, proofReference || null])

    const orderRow = await getOrderDetail(orderId, client)
    await enqueueOrderEvent(client, 'payment_proof_sent', orderRow, { proofComment: proofComment || null, proofReference: proofReference || null })
    return orderRow
  })
}

async function managerConfirmPayment(payload = {}) {
  const orderId = Number(payload.orderId)
  if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('orderId is required')
  const managerLabel = String(payload.managerUserLabel || payload.actorId || 'manager').trim() || 'manager'

  return withTx(async (client) => {
    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (!orderRes.rowCount) throw new Error('order not found')
    const order = orderRes.rows[0]
    if (![ORDER_STATUS.AWAITING_PAYMENT, ORDER_STATUS.PAYMENT_PROOF_SENT].includes(String(order.status))) {
      throw new Error('payment cannot be confirmed from current status')
    }

    await client.query(`
      UPDATE orders
      SET status = $1, paid_confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
    `, [ORDER_STATUS.PAID_CONFIRMED, orderId])

    await client.query(`
      INSERT INTO payments (order_id, status, confirmed_at, confirmed_by_label)
      VALUES ($1, 'paid_confirmed', CURRENT_TIMESTAMP, $2)
      ON CONFLICT(order_id) DO UPDATE
      SET status = 'paid_confirmed',
          confirmed_at = CURRENT_TIMESTAMP,
          confirmed_by_label = $2,
          updated_at = CURRENT_TIMESTAMP
    `, [orderId, managerLabel])

    // Снять активные резервы — товар выкуплен
    const reservations = await client.query(`
      SELECT * FROM inventory_reservations
      WHERE order_id = $1 AND status = 'active'
      FOR UPDATE
    `, [orderId])
    for (const reservation of reservations.rows) {
      await client.query(`
        UPDATE catalog_items
        SET qty_total = qty_total - $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
      `, [reservation.reserved_qty, reservation.catalog_item_id])
      await client.query(`
        UPDATE inventory_reservations
        SET status = 'fulfilled', released_at = CURRENT_TIMESTAMP, release_reason = 'paid_confirmed'
        WHERE id = $1 AND status = 'active'
      `, [reservation.id])
    }

    const orderRow = await getOrderDetail(orderId, client)
    await enqueueOrderEvent(client, 'payment_confirmed', orderRow)
    await auditLog(client, 'order', orderId, 'payment_confirmed', 'manager', managerLabel)
    return orderRow
  })
}

async function runAutoCancelExpiredOrders(payload = {}) {
  const now = payload.now ? new Date(payload.now) : new Date()
  const todayMskKey = getMoscowDateKey(now)
  const todayMskStartUtcIso = getMoscowDayStartUtc(now).toISOString()

  const candidates = await pool.query(`
    SELECT id
    FROM orders
    WHERE status IN ('awaiting_payment', 'payment_proof_sent')
      AND payment_due_at IS NOT NULL
      AND payment_due_at < $1
    ORDER BY id ASC
  `, [todayMskStartUtcIso])

  let cancelled = 0
  let releasedQty = 0
  const orders = []
  for (const row of candidates.rows) {
    const result = await applyOrderCancellation({
      orderId: Number(row.id),
      nextStatus: ORDER_STATUS.EXPIRED,
      cancelReason: `auto_cancel_00_00_msk_${todayMskKey}`,
      notificationEventType: 'payment_expired'
    })
    cancelled += 1
    releasedQty = round6(releasedQty + toNumber(result.releasedQty))
    orders.push({
      orderId: Number(result.order.id),
      supplierId: Number(result.order.supplier_id),
      telegramUserId: result.order.telegram_user_id_snapshot || null,
      status: result.order.status
    })
  }

  return {
    todayMskKey,
    todayMskStartUtcIso,
    scanned: candidates.rowCount,
    cancelled,
    releasedQty,
    orderIds: orders.map((row) => row.orderId),
    orders
  }
}

async function replaceSupplierCatalog(payload = {}) {
  let items = Array.isArray(payload.items) ? payload.items : []

  // Web mode: load items from a completed job in DB
  if (!items.length && payload.jobId) {
    const jobRow = await pool.query(`SELECT result_data, supplier_id FROM jobs WHERE id = $1 AND status = 'completed'`, [Number(payload.jobId)])
    if (!jobRow.rowCount || !jobRow.rows[0].result_data) throw new Error('Job not found or not completed')
    const jobData = jobRow.rows[0]
    items = await parseCategorizedWorkbook(jobData.result_data)
    if (!payload.supplierId) payload = { ...payload, supplierId: jobData.supplier_id }
  }

  if (!items.length) throw new Error('items is required')
  const supplierName = String(payload.supplierName || payload.supplier?.name || '').trim()
  const supplierInn = String(payload.supplierInn || payload.supplier?.inn || '').trim()
  const sourceJobId = payload.sourceJobId || payload.jobId || null

  return withTx(async (client) => {
    let supplierId = parsePositiveInt(payload.supplierId || payload.supplier?.id)
    let supplier
    if (supplierId) {
      const byId = await client.query(`SELECT * FROM suppliers WHERE id = $1 LIMIT 1`, [supplierId])
      supplier = byId.rows[0] || null
    }
    if (!supplier && supplierInn) {
      const byInn = await client.query(`SELECT * FROM suppliers WHERE inn = $1 AND is_active = TRUE LIMIT 1`, [supplierInn])
      supplier = byInn.rows[0] || null
    }
    if (!supplier) {
      if (!supplierName || !supplierInn) throw new Error('supplierName and supplierInn are required')
      const ins = await client.query(`INSERT INTO suppliers (name, inn) VALUES ($1,$2) RETURNING *`, [supplierName, supplierInn])
      supplier = ins.rows[0]
    } else {
      const upd = await client.query(`
        UPDATE suppliers
        SET name = COALESCE($1, name),
            inn = COALESCE(NULLIF($2, ''), inn),
            is_active = TRUE
        WHERE id = $3
        RETURNING *
      `, [supplierName || null, supplierInn || null, supplier.id])
      supplier = upd.rows[0]
    }
    supplierId = Number(supplier.id)

    // Archive old items instead of DELETE (preserves FK references from order_items)
    const arch = await client.query(`
      UPDATE catalog_items SET status = 'archived', updated_at = CURRENT_TIMESTAMP
      WHERE supplier_id = $1 AND status != 'archived'
    `, [supplierId])
    let inserted = 0
    let totalQty = 0
    let totalAmountRub = 0
    for (const item of items) {
      const categoryName = String(item.categoryName || item.category_name || '').trim()
      const productName = String(item.productName || item.product_name || '').trim()
      if (!categoryName || !productName) continue
      const qtyTotal = round6(toNumber(item.qtyTotal ?? item.qty_total))
      const amountRub = round2(toNumber(item.amountRub ?? item.amount_rub))
      const unitPriceRub = round6(toNumber(item.unitPriceRub ?? item.unit_price_rub))
      const productNote = String(item.productNote || item.product_note || '').trim() || null
      await client.query(`
        INSERT INTO catalog_items (
          supplier_id, source_job_id, source_sheet_name, source_row_number,
          category_name, product_name, product_code, unit,
          qty_total, qty_available, amount_rub, unit_price_rub, product_note, status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'active')
      `, [
        supplierId,
        sourceJobId,
        item.sourceSheetName || item.source_sheet_name || null,
        item.sourceRowNumber || item.source_row_number || null,
        categoryName,
        productName,
        item.productCode || item.product_code || null,
        item.unit || null,
        qtyTotal,
        qtyTotal,
        amountRub,
        unitPriceRub,
        productNote
      ])
      inserted += 1
      totalQty = round6(totalQty + qtyTotal)
      totalAmountRub = round2(totalAmountRub + amountRub)
    }

    const refresh = await client.query(`
      INSERT INTO catalog_refresh_log (supplier_id, source_job_id, deleted_items_count, inserted_items_count, total_qty, total_amount_rub)
      VALUES ($1,$2,$3,$4,$5,$6)
      RETURNING id
    `, [supplierId, sourceJobId, arch.rowCount || 0, inserted, totalQty, totalAmountRub])

    const outbox = await client.query(`
      INSERT INTO notification_outbox (channel, audience_type, event_type, supplier_id, payload_json, status)
      VALUES ('telegram', 'all_bot_users', 'supplier_catalog_updated', $1, $2::jsonb, 'pending')
      RETURNING id
    `, [supplierId, JSON.stringify({
      event: 'supplier_catalog_updated',
      supplierId,
      supplierName: supplier.name,
      sourceJobId,
      itemsCount: inserted,
      totalQty,
      totalAmountRub,
      createdAt: new Date().toISOString()
    })])

    return {
      supplierId,
      supplierName: supplier.name,
      archivedItems: arch.rowCount || 0,
      insertedItems: inserted,
      totalQty,
      totalAmountRub,
      refreshLogId: Number(refresh.rows[0].id),
      outboxEventId: Number(outbox.rows[0].id)
    }
  })
}

// ──────────────────────────────────────────────────────────
// Categorization pipeline (web mode)
// ──────────────────────────────────────────────────────────

function broadcastJobEvent(jobId, eventData) {
  const job = runningJobs.get(String(jobId))
  if (!job) return
  const packet = `data: ${JSON.stringify(eventData)}\n\n`
  for (const res of job.sseClients) {
    try { res.write(packet) } catch (_) { job.sseClients.delete(res) }
  }
}

async function getSetting(key) {
  const res = await pool.query(`SELECT value FROM settings WHERE key = $1`, [key])
  return res.rowCount ? res.rows[0].value : null
}

async function getSettings(keys) {
  const values = {}
  for (const key of keys) {
    values[key] = await getSetting(key)
  }
  return values
}

async function setSetting(key, value) {
  await pool.query(`
    INSERT INTO settings (key, value) VALUES ($1, $2)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
  `, [key, String(value ?? '')])
}

async function getCacheOps(supplierId) {
  const sid = supplierId ? Number(supplierId) : null
  // Pre-load all cache entries for this supplier into memory (categorizer uses sync ops)
  const rows = sid
    ? (await pool.query(`SELECT product_name_hash, category FROM category_cache WHERE supplier_id = $1`, [sid])).rows
    : (await pool.query(`SELECT product_name_hash, category FROM category_cache WHERE supplier_id IS NULL`)).rows
  const memCache = new Map(rows.map(r => [r.product_name_hash, r.category]))
  const pendingStores = []

  return {
    lookup: (hash) => memCache.get(hash) || null,
    store: (hash, productName, category) => {
      memCache.set(hash, category)
      pendingStores.push({ hash, productName, category })
      // Async flush periodically (fire-and-forget)
      if (pendingStores.length % 20 === 0) {
        const batch = pendingStores.splice(0)
        Promise.all(batch.map(({ hash: h, productName: pn, category: cat }) =>
          pool.query(`
            INSERT INTO category_cache (supplier_id, product_name_hash, product_name, category, source, updated_at)
            VALUES ($1, $2, $3, $4, 'api', CURRENT_TIMESTAMP)
            ON CONFLICT (supplier_id, product_name_hash) DO UPDATE
              SET category = EXCLUDED.category, source = 'api', updated_at = CURRENT_TIMESTAMP
          `, [sid, h, pn, cat])
        )).catch(() => {})
      }
    },
    flush: async () => {
      if (!pendingStores.length) return
      const batch = pendingStores.splice(0)
      await Promise.all(batch.map(({ hash: h, productName: pn, category: cat }) =>
        pool.query(`
          INSERT INTO category_cache (supplier_id, product_name_hash, product_name, category, source, updated_at)
          VALUES ($1, $2, $3, $4, 'api', CURRENT_TIMESTAMP)
          ON CONFLICT (supplier_id, product_name_hash) DO UPDATE
            SET category = EXCLUDED.category, source = 'api', updated_at = CURRENT_TIMESTAMP
        `, [sid, h, pn, cat])
      )).catch(() => {})
    }
  }
}

async function runCategorizationJob(jobId, fileBuffer, filename, supplierId, options) {
  const jobKey = String(jobId)
  const abort = new AbortController()
  const sseClients = new Set()
  runningJobs.set(jobKey, { abort, sseClients })

  // Ping job SSE clients every 10s to prevent idle connection timeouts (especially with slow Ollama batches)
  const pingPacket = `event: ping\ndata: ${JSON.stringify({ ok: true })}\n\n`
  const ssePing = setInterval(() => {
    for (const sseRes of sseClients) {
      try { sseRes.write(pingPacket) } catch (_) { sseClients.delete(sseRes) }
    }
  }, 10000)
  if (typeof ssePing.unref === 'function') ssePing.unref()

  const sendProgress = (data) => broadcastJobEvent(jobId, { type: 'progress', ...data })

  try {
    // Update job status to processing
    await pool.query(`UPDATE jobs SET status='processing' WHERE id=$1`, [jobId])

    // Parse Excel
    sendProgress({ phase: 'parsing', supplierId })
    const { products } = await parseInputExcel(fileBuffer)
    const total = products.length

    await pool.query(`UPDATE jobs SET total_products=$1 WHERE id=$2`, [total, jobId])
    sendProgress({ phase: 'cache', total, supplierId })

    const model = String(options.model || 'claude-haiku-4-5-20251001')
    const ollamaUrl = String(options.ollamaUrl || '').trim()
    const isOllama = model.startsWith('ollama:')

    // Для Ollama API-ключ Anthropic не нужен; для Claude — обязателен
    let apiKey = ''
    if (isOllama) {
      if (!ollamaUrl) throw new Error('Ollama URL не указан. Настройте его в Настройках.')
    } else {
      apiKey = await getSetting('anthropicApiKey')
      if (!apiKey) throw new Error('Anthropic API key not configured. Go to Settings and add your key.')
    }

    // Локальная модель обрабатывает запросы последовательно; облако — параллельно
    const concurrency = isOllama ? 1 : 3
    const batchSize = Number(options.batchSize) || (isOllama ? 15 : 150)
    const cacheOps = await getCacheOps(supplierId)

    // Categorize
    const { categorized, cacheHits: cacheHitsFromResult, total: totalFromResult } = await categorizeProducts({
      products,
      apiKey,
      model,
      ollamaUrl: isOllama ? ollamaUrl : null,
      batchSize,
      concurrency,
      cacheOps,
      signal: abort.signal,
      onProgress: (data) => {
        sendProgress({ phase: 'categorizing', supplierId, ...data })
      }
    })

    // Flush remaining cache writes to DB
    await cacheOps.flush().catch(() => {})

    // Generate output Excel
    sendProgress({ phase: 'writing', supplierId })
    // Fetch supplier name + INN from DB for Excel header
    let supplierInfo = { name: options.supplierName || '', inn: '' }
    if (supplierId) {
      const supRes = await pool.query(`SELECT name, inn FROM suppliers WHERE id = $1`, [supplierId])
      if (supRes.rowCount) supplierInfo = { name: supRes.rows[0].name, inn: supRes.rows[0].inn || '' }
    }
    const resultBuffer = await generateOutputExcel(categorized, supplierInfo)

    // Build category summary
    const categorySummary = {}
    for (const [catName, items] of categorized) {
      categorySummary[catName] = {
        count: items.length,
        amount: items.reduce((s, p) => s + (Number(p.amount) || 0), 0)
      }
    }

    const cacheHitsCount = cacheHitsFromResult || 0

    // Store result in DB
    await pool.query(`
      UPDATE jobs SET
        status='completed',
        categorized_products=$1,
        cache_hits=$2,
        category_summary_json=$3,
        result_data=$4,
        completed_at=CURRENT_TIMESTAMP
      WHERE id=$5
    `, [
      products.length,
      cacheHitsCount,
      JSON.stringify(categorySummary),
      resultBuffer,
      jobId
    ])

    const finalEvent = {
      type: 'complete',
      jobId,
      supplierId,
      totalProducts: total,
      cacheHits: cacheHitsCount,
      categorySummary
    }
    broadcastJobEvent(jobId, finalEvent)

    clearInterval(ssePing)
    // Close all SSE clients for this job
    for (const res of sseClients) {
      try { res.end() } catch (_) {}
    }
    runningJobs.delete(jobKey)
  } catch (err) {
    clearInterval(ssePing)
    const cancelled = err.name === 'AbortError' || (err.message && err.message.includes('aborted'))
    const status = cancelled ? 'cancelled' : 'failed'
    const message = cancelled ? 'Cancelled' : String(err.message || err)

    await pool.query(`
      UPDATE jobs SET status=$1, error_message=$2, completed_at=CURRENT_TIMESTAMP WHERE id=$3
    `, [status, message, jobId]).catch(() => {})

    broadcastJobEvent(jobId, { type: 'error', jobId, supplierId, error: message })
    for (const res of sseClients) {
      try { res.end() } catch (_) {}
    }
    runningJobs.delete(jobKey)
    if (!cancelled) console.error(`[job:${jobId}] failed:`, err)
  }
}

async function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const MAX = 50 * 1024 * 1024 // 50 MB
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX) { req.destroy(); reject(new Error('File too large (max 50 MB)')); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function serveStaticFile(res, filePath, mimeType) {
  try {
    const data = await fs.promises.readFile(filePath)
    res.writeHead(200, corsHeaders({ 'Content-Type': mimeType, 'Content-Length': data.length, 'Cache-Control': 'no-cache' }))
    res.end(data)
  } catch (_) {
    sendError(res, 404, 'File not found', 'NOT_FOUND')
  }
}

function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff' }
  return types[ext] || 'application/octet-stream'
}

function broadcast(eventType, payload = {}) {
  const packet = JSON.stringify({ eventType, payload, at: new Date().toISOString() })
  for (const c of sseClients) {
    if (c.telegramUserId && payload.telegramUserId != null && String(payload.telegramUserId) !== c.telegramUserId) continue
    if (c.supplierId && payload.supplierId == null) continue
    if (c.supplierId && payload.supplierId != null && Number(payload.supplierId) !== c.supplierId) continue
    try {
      c.res.write(`event: ${eventType}\n`)
      c.res.write(`data: ${packet}\n\n`)
    } catch (_) {
      sseClients.delete(c)
    }
  }
}

function handleSse(req, res, url) {
  const telegramUserId = String(url.searchParams.get('telegramUserId') || '').trim() || null
  const supplierId = parsePositiveInt(url.searchParams.get('supplierId')) || null
  res.writeHead(200, corsHeaders({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive'
  }))
  const client = { res, telegramUserId, supplierId }
  sseClients.add(client)
  res.write('event: connected\n')
  res.write(`data: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`)
  req.on('close', () => sseClients.delete(client))
}

async function handleMiniAppStatic(res, asset = 'index.html') {
  const meta = MINIAPP_FILES[asset]
  if (!meta) {
    sendError(res, 404, 'Mini app asset not found', 'ASSET_NOT_FOUND')
    return
  }
  const fullPath = path.join(MINIAPP_DIR, meta.file)
  const data = await fs.promises.readFile(fullPath)
  sendBuffer(res, 200, meta.contentType, data, { 'Cache-Control': asset === 'index.html' ? 'no-store' : 'public, max-age=120' })
}

function startNotificationWorker() {
  let running = false
  notificationsRuntime.started = true
  notificationsRuntime.stoppedAt = null
  notificationsRuntime.intervalMs = NOTIFICATIONS_TICK_MS

  const tick = async () => {
    if (running) return
    running = true
    notificationsRuntime.inTick = true
    notificationsRuntime.lastTickStartedAt = new Date().toISOString()
    const startedAt = Date.now()
    try {
      const result = await processNotificationOutbox()
      notificationsRuntime.tickCount += 1
      notificationsRuntime.lastResult = {
        skipped: !!result.skipped,
        fetched: result.fetched || 0,
        processed: result.processed || 0,
        sent: result.sent || 0,
        errors: result.errors || 0,
        sentMessages: result.sentMessages || 0,
        reason: result.reason || null,
        dryRun: !!result.config?.dryRun
      }
      notificationsRuntime.lastError = null
      notificationsRuntime.lastErrorAt = null
    } catch (err) {
      notificationsRuntime.tickCount += 1
      notificationsRuntime.lastError = String(err.message || err)
      notificationsRuntime.lastErrorAt = new Date().toISOString()
    } finally {
      notificationsRuntime.lastTickFinishedAt = new Date().toISOString()
      notificationsRuntime.lastDurationMs = Date.now() - startedAt
      notificationsRuntime.inTick = false
      running = false
    }
  }

  tick()
  const timer = setInterval(tick, NOTIFICATIONS_TICK_MS)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    notificationsRuntime.inTick = false
    notificationsRuntime.stoppedAt = new Date().toISOString()
  }
}

function startAutoCancelScheduler() {
  let running = false
  autoCancelRuntime.started = true
  autoCancelRuntime.stoppedAt = null

  const tick = async () => {
    if (running) return
    running = true
    autoCancelRuntime.inTick = true
    autoCancelRuntime.tickCount += 1
    autoCancelRuntime.lastTickAt = new Date().toISOString()
    try {
      const now = new Date()
      const gate = shouldRunMidnightMoscowJob(now, autoCancelRuntime.lastRunMskDate)
      if (gate.shouldRun) {
        const result = await runAutoCancelExpiredOrders({ now })
        autoCancelRuntime.lastRunMskDate = gate.currentMskDate
        autoCancelRuntime.lastResult = result
        for (const row of result.orders || []) {
          broadcast('order_changed', {
            orderId: row.orderId,
            supplierId: row.supplierId,
            telegramUserId: row.telegramUserId,
            status: ORDER_STATUS.EXPIRED
          })
          broadcast('catalog_changed', { supplierId: row.supplierId })
        }
      }
      autoCancelRuntime.lastError = null
      autoCancelRuntime.lastErrorAt = null
    } catch (err) {
      autoCancelRuntime.lastError = String(err.message || err)
      autoCancelRuntime.lastErrorAt = new Date().toISOString()
    } finally {
      autoCancelRuntime.inTick = false
      running = false
    }
  }

  tick()
  const timer = setInterval(tick, 30_000)
  if (typeof timer.unref === 'function') timer.unref()

  return () => {
    clearInterval(timer)
    autoCancelRuntime.inTick = false
    autoCancelRuntime.stoppedAt = new Date().toISOString()
  }
}

async function handleRequest(req, res) {
  try {
    if (req.method === 'OPTIONS') {
      sendJson(res, 200, { ok: true })
      return
    }

    const url = new URL(req.url, `http://${HOST}:${PORT}`)
    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'crm-import-backend', mode: 'postgres', now: new Date().toISOString() })
      return
    }

    if (req.method === 'GET' && pathname === '/api/realtime/stream') {
      handleSse(req, res, url)
      return
    }

    if (req.method === 'GET' && pathname === '/miniapp') {
      await handleMiniAppStatic(res, 'index.html')
      return
    }
    const mini = pathname.match(/^\/miniapp\/(.+)$/)
    if (req.method === 'GET' && mini) {
      await handleMiniAppStatic(res, decodeURIComponent(mini[1]))
      return
    }

    if (req.method === 'GET' && pathname === '/api/suppliers') {
      sendJson(res, 200, { success: true, suppliers: await listSuppliers() })
      return
    }

    if (req.method === 'POST' && pathname === '/api/suppliers/add') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const supplier = await createSupplier(body || {})
      sendJson(res, 200, { success: true, supplier })
      broadcast('supplier_changed', { supplierId: Number(supplier.id), action: 'created' })
      return
    }

    const supplierUpdate = pathname.match(/^\/api\/suppliers\/(\d+)\/update$/)
    if (req.method === 'POST' && supplierUpdate) {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const supplier = await updateSupplier(Number(supplierUpdate[1]), body || {})
      sendJson(res, 200, { success: true, supplier })
      broadcast('supplier_changed', { supplierId: Number(supplier.id), action: 'updated' })
      return
    }

    const supplierDelete = pathname.match(/^\/api\/suppliers\/(\d+)\/delete$/)
    if (req.method === 'POST' && supplierDelete) {
      assertAdmin(req)
      const supplier = await deleteSupplier(Number(supplierDelete[1]))
      sendJson(res, 200, { success: true, supplier })
      broadcast('supplier_changed', { supplierId: Number(supplier.id), action: 'deleted' })
      return
    }

    if (req.method === 'GET' && pathname === '/api/catalog') {
      const items = await listCatalog({
        supplierId: parseIntOrNull(url.searchParams.get('supplierId')),
        onlyAvailable: parseBool(url.searchParams.get('onlyAvailable'), true),
        categoryName: url.searchParams.get('category') || undefined,
        search: url.searchParams.get('search') || undefined,
        limit: parseIntOrNull(url.searchParams.get('limit')) || 500
      })
      sendJson(res, 200, { success: true, items })
      return
    }

    if (req.method === 'GET' && pathname === '/api/catalog/categories') {
      const categories = await listCatalogCategories(parseIntOrNull(url.searchParams.get('supplierId')))
      sendJson(res, 200, { success: true, categories })
      return
    }

    if (req.method === 'GET' && pathname === '/api/runtime/status') {
      assertAdmin(req)
      const notifications = await getNotificationWorkerStatus()
      sendJson(res, 200, {
        success: true,
        runtime: {
          backend: { mode: 'postgres', host: HOST, port: PORT, sseClients: sseClients.size },
          notifications,
          telegramBot: {
            success: false,
            config: { enabled: false, hasToken: !!TELEGRAM_BOT_TOKEN },
            runtime: null,
            state: null
          },
          commerce: {
            autoCancelLastRunMskDate: autoCancelRuntime.lastRunMskDate || null,
            runtime: { ...autoCancelRuntime }
          },
          mockApi: {
            success: true,
            settings: {
              enabled: false,
              host: null,
              port: null,
              adminTokenConfigured: !!ADMIN_TOKEN
            },
            runtime: { listening: false, boundHost: null, boundPort: null }
          }
        },
        now: new Date().toISOString()
      })
      return
    }

    if (req.method === 'GET' && pathname === '/api/miniapp/bootstrap') {
      const telegramUserId = normalizeTelegramUserId(url.searchParams.get('telegramUserId'))
      const [profile, suppliers] = await Promise.all([
        getCustomerProfile(telegramUserId),
        listSuppliers()
      ])
      sendJson(res, 200, { success: true, telegramUserId, profile, suppliers, now: new Date().toISOString() })
      return
    }

    if (req.method === 'POST' && pathname === '/api/customers/upsert') {
      const body = await readJsonBody(req)
      const data = await upsertCustomerProfile(body || {})
      sendJson(res, 200, { success: true, data })
      return
    }

    if (req.method === 'GET' && pathname === '/api/customers') {
      assertAdmin(req)
      const customers = await listCustomers({
        search: url.searchParams.get('search') || undefined,
        supplierId: parseIntOrNull(url.searchParams.get('supplierId')) || undefined,
        limit: parseIntOrNull(url.searchParams.get('limit')) || 300
      })
      sendJson(res, 200, { success: true, customers })
      return
    }

    const customerGet = pathname.match(/^\/api\/customers\/([^/]+)$/)
    if (req.method === 'GET' && customerGet) {
      const telegramUserId = decodeURIComponent(customerGet[1])
      const data = await getCustomerProfile(telegramUserId)
      sendJson(res, 200, { success: true, data })
      return
    }

    if (req.method === 'POST' && pathname === '/api/orders/reserve') {
      const body = await readJsonBody(req)
      const order = await createReservationOrder(body || {})
      sendJson(res, 200, { success: true, order })
      broadcast('order_changed', { orderId: Number(order.id), supplierId: Number(order.supplier_id), telegramUserId: order.telegram_user_id_snapshot, status: order.status })
      broadcast('catalog_changed', { supplierId: Number(order.supplier_id) })
      return
    }

    const customerOrders = pathname.match(/^\/api\/customers\/([^/]+)\/orders$/)
    if (req.method === 'GET' && customerOrders) {
      const telegramUserId = decodeURIComponent(customerOrders[1])
      const orders = await listOrders({
        telegramUserId,
        status: url.searchParams.get('status') || undefined,
        supplierId: parseIntOrNull(url.searchParams.get('supplierId')) || undefined,
        limit: parseIntOrNull(url.searchParams.get('limit')) || 100
      })
      sendJson(res, 200, { success: true, orders })
      return
    }

    const customerOrder = pathname.match(/^\/api\/customers\/([^/]+)\/orders\/(\d+)$/)
    if (req.method === 'GET' && customerOrder) {
      const telegramUserId = decodeURIComponent(customerOrder[1])
      const orderId = Number(customerOrder[2])
      const order = await getOrderDetail(orderId)
      if (!order) {
        sendError(res, 404, 'Order not found', 'ORDER_NOT_FOUND')
        return
      }
      if (String(order.telegram_user_id_snapshot || '') !== String(telegramUserId)) {
        sendError(res, 403, 'Order does not belong to this telegram user', 'ORDER_ACCESS_DENIED')
        return
      }
      sendJson(res, 200, { success: true, order })
      return
    }

    const customerCancel = pathname.match(/^\/api\/customers\/([^/]+)\/orders\/(\d+)\/cancel$/)
    if (req.method === 'POST' && customerCancel) {
      const telegramUserId = decodeURIComponent(customerCancel[1])
      const orderId = Number(customerCancel[2])
      const order = await getOrderDetail(orderId)
      if (!order) {
        sendError(res, 404, 'Order not found', 'ORDER_NOT_FOUND')
        return
      }
      if (String(order.telegram_user_id_snapshot || '') !== String(telegramUserId)) {
        sendError(res, 403, 'Order does not belong to this telegram user', 'ORDER_ACCESS_DENIED')
        return
      }
      const body = await readJsonBody(req)
      const result = await applyOrderCancellation({
        orderId,
        nextStatus: ORDER_STATUS.CANCELLED_BY_CLIENT,
        cancelReason: body?.cancelReason || 'cancelled_from_mini_app',
        notificationEventType: 'order_cancelled'
      })
      sendJson(res, 200, { success: true, ...result })
      broadcast('order_changed', { orderId: Number(result.order.id), supplierId: Number(result.order.supplier_id), telegramUserId, status: result.order.status })
      broadcast('catalog_changed', { supplierId: Number(result.order.supplier_id) })
      return
    }

    const customerProof = pathname.match(/^\/api\/customers\/([^/]+)\/orders\/(\d+)\/payment-proof$/)
    if (req.method === 'POST' && customerProof) {
      const telegramUserId = decodeURIComponent(customerProof[1])
      const orderId = Number(customerProof[2])
      const order = await getOrderDetail(orderId)
      if (!order) {
        sendError(res, 404, 'Order not found', 'ORDER_NOT_FOUND')
        return
      }
      if (String(order.telegram_user_id_snapshot || '') !== String(telegramUserId)) {
        sendError(res, 403, 'Order does not belong to this telegram user', 'ORDER_ACCESS_DENIED')
        return
      }
      const body = await readJsonBody(req)
      const updated = await markPaymentProofSent({
        ...(body || {}),
        orderId,
        proofReference: body?.proofReference || 'mini_app'
      })
      sendJson(res, 200, { success: true, order: updated })
      broadcast('order_changed', { orderId: Number(updated.id), supplierId: Number(updated.supplier_id), telegramUserId, status: updated.status })
      return
    }

    if (req.method === 'GET' && pathname === '/api/orders') {
      assertAdmin(req)
      const orders = await listOrders({
        status: url.searchParams.get('status') || undefined,
        supplierId: parseIntOrNull(url.searchParams.get('supplierId')) || undefined,
        telegramUserId: url.searchParams.get('telegramUserId') || undefined,
        limit: parseIntOrNull(url.searchParams.get('limit')) || 100
      })
      sendJson(res, 200, { success: true, orders })
      return
    }

    const orderGet = pathname.match(/^\/api\/orders\/(\d+)$/)
    if (req.method === 'GET' && orderGet) {
      assertAdmin(req)
      const order = await getOrderDetail(Number(orderGet[1]))
      if (!order) {
        sendError(res, 404, 'Order not found', 'ORDER_NOT_FOUND')
        return
      }
      sendJson(res, 200, { success: true, order })
      return
    }

    const orderConfirm = pathname.match(/^\/api\/orders\/(\d+)\/confirm$/)
    if (req.method === 'POST' && orderConfirm) {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const result = await managerConfirmOrder({ ...(body || {}), orderId: Number(orderConfirm[1]) })
      sendJson(res, 200, { success: true, ...result })
      broadcast('order_changed', { orderId: Number(result.order.id), supplierId: Number(result.order.supplier_id), telegramUserId: result.order.telegram_user_id_snapshot, status: result.order.status })
      return
    }

    const orderCancel = pathname.match(/^\/api\/orders\/(\d+)\/cancel$/)
    if (req.method === 'POST' && orderCancel) {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const requestedStatus = String(body?.status || '').trim()
      const nextStatus = [
        ORDER_STATUS.CANCELLED_BY_MANAGER,
        ORDER_STATUS.CANCELLED_BY_CLIENT,
        ORDER_STATUS.EXPIRED
      ].includes(requestedStatus)
        ? requestedStatus
        : ORDER_STATUS.CANCELLED_BY_MANAGER
      const result = await applyOrderCancellation({
        orderId: Number(orderCancel[1]),
        nextStatus,
        cancelReason: body?.cancelReason || null,
        notificationEventType: body?.notificationEventType || 'order_cancelled'
      })
      sendJson(res, 200, { success: true, ...result })
      broadcast('order_changed', { orderId: Number(result.order.id), supplierId: Number(result.order.supplier_id), telegramUserId: result.order.telegram_user_id_snapshot, status: result.order.status })
      broadcast('catalog_changed', { supplierId: Number(result.order.supplier_id) })
      return
    }

    const orderConfirmPayment = pathname.match(/^\/api\/orders\/(\d+)\/confirm-payment$/)
    if (req.method === 'POST' && orderConfirmPayment) {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const order = await managerConfirmPayment({ ...(body || {}), orderId: Number(orderConfirmPayment[1]) })
      sendJson(res, 200, { success: true, order })
      broadcast('order_changed', { orderId: Number(order.id), supplierId: Number(order.supplier_id), telegramUserId: order.telegram_user_id_snapshot, status: order.status })
      return
    }

    // ── Export order items to Excel ──
    const orderExport = pathname.match(/^\/api\/orders\/(\d+)\/export-xlsx$/)
    if (req.method === 'GET' && orderExport) {
      assertAdmin(req)
      const orderId = Number(orderExport[1])
      const order = await getOrderDetail(orderId)
      if (!order) { sendError(res, 404, 'Order not found'); return }

      const wb = new ExcelJS.Workbook()
      wb.creator = 'CRM Import'
      const ws = wb.addWorksheet('Заказ')

      const items = order.items || []
      const hasNotes = items.some(it => it.product_note)
      // Колонки: № | Наименование | Код | Количество | Цена | Сумма [ | Примечание ]
      // "№" — порядковый номер товара из ИСХОДНОГО файла поставщика (source_row_number),
      // нужен менеджеру чтобы сопоставить позиции с присылаемыми остатками.
      const cols = hasNotes
        ? ['№', 'Наименование', 'Код', 'Количество', 'Цена', 'Сумма', 'Примечание']
        : ['№', 'Наименование', 'Код', 'Количество', 'Цена', 'Сумма']
      const colCount = cols.length
      const lastColLetter = String.fromCharCode('A'.charCodeAt(0) + colCount - 1)

      // Header with supplier info
      ws.mergeCells(`A1:${lastColLetter}1`)
      const titleCell = ws.getCell('A1')
      titleCell.value = `${order.supplier_name || ''} — Заказ ${order.order_code || `#${order.id}`}`
      titleCell.font = { bold: true, size: 13, name: 'Segoe UI' }
      titleCell.alignment = { horizontal: 'center', vertical: 'middle' }
      ws.getRow(1).height = 30

      ws.mergeCells(`A2:${lastColLetter}2`)
      const infoCell = ws.getCell('A2')
      infoCell.value = `Клиент: ${order.customer_full_name_snapshot || '—'}  |  Компания: ${order.company_name_snapshot || '—'}  |  ИНН: ${order.company_inn_snapshot || '—'}`
      infoCell.font = { size: 10, name: 'Segoe UI' }
      infoCell.alignment = { horizontal: 'center' }

      // Column headers
      const headerRow = ws.getRow(4)
      cols.forEach((h, i) => { headerRow.getCell(i + 1).value = h })
      headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Segoe UI', size: 10 }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } }
        cell.alignment = { vertical: 'middle', horizontal: 'center' }
        cell.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } }
      })
      headerRow.height = 25

      ws.getColumn(1).width = 8    // №
      ws.getColumn(2).width = 55   // Наименование
      ws.getColumn(3).width = 18   // Код
      ws.getColumn(4).width = 14   // Количество
      ws.getColumn(5).width = 14   // Цена
      ws.getColumn(6).width = 18   // Сумма
      if (hasNotes) ws.getColumn(7).width = 22  // Примечание

      let totalQty = 0, totalAmount = 0
      items.forEach((item, idx) => {
        const row = ws.getRow(5 + idx)
        row.getCell(1).value = item.source_row_number || ''
        row.getCell(2).value = item.product_name_snapshot || ''
        row.getCell(3).value = item.product_code_snapshot || ''
        row.getCell(4).value = Number(item.qty) || 0
        row.getCell(5).value = Number(item.unit_price_rub) || 0
        row.getCell(6).value = Number(item.amount_rub) || 0
        if (hasNotes) row.getCell(7).value = item.product_note || ''
        totalQty += Number(item.qty) || 0
        totalAmount += Number(item.amount_rub) || 0
        row.eachCell((cell) => {
          cell.font = { name: 'Segoe UI', size: 10 }
          cell.border = { top: { style: 'thin', color: { argb: 'FFD9D9D9' } }, bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } }, left: { style: 'thin', color: { argb: 'FFD9D9D9' } }, right: { style: 'thin', color: { argb: 'FFD9D9D9' } } }
        })
        row.getCell(1).alignment = { horizontal: 'center' }
        row.getCell(4).numFmt = '#,##0'
        row.getCell(5).numFmt = '#,##0.00'
        row.getCell(6).numFmt = '#,##0.00'
        if (hasNotes && item.product_note) {
          row.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CC' } }
        }
      })

      // Totals row
      const totRow = ws.getRow(5 + items.length)
      totRow.getCell(2).value = 'ИТОГО'
      totRow.getCell(2).font = { bold: true, name: 'Segoe UI', size: 10 }
      totRow.getCell(4).value = totalQty
      totRow.getCell(4).numFmt = '#,##0'
      totRow.getCell(6).value = totalAmount
      totRow.getCell(6).numFmt = '#,##0.00'
      for (let c = 1; c <= colCount; c++) {
        const cell = totRow.getCell(c)
        cell.font = { ...(cell.font || {}), bold: true, name: 'Segoe UI', size: 10 }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
        cell.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } }
      }

      const buf = await wb.xlsx.writeBuffer()
      const filename = `order_${order.order_code || order.id}.xlsx`
      res.writeHead(200, corsHeaders({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'Content-Length': buf.length
      }))
      res.end(Buffer.from(buf))
      return
    }

    if (req.method === 'POST' && pathname === '/api/commerce/auto-cancel') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const result = await runAutoCancelExpiredOrders({ ...(body || {}) })
      if (body?.markDailyRun !== false) {
        autoCancelRuntime.lastRunMskDate = result.todayMskKey
      }
      autoCancelRuntime.lastResult = result
      sendJson(res, 200, { success: true, ...result })
      for (const row of result.orders || []) {
        broadcast('order_changed', {
          orderId: row.orderId,
          supplierId: row.supplierId,
          telegramUserId: row.telegramUserId,
          status: ORDER_STATUS.EXPIRED
        })
        broadcast('catalog_changed', { supplierId: row.supplierId })
      }
      return
    }

    if (req.method === 'GET' && pathname === '/api/notifications/outbox/stats') {
      assertAdmin(req)
      const status = await getNotificationWorkerStatus()
      sendJson(res, 200, status)
      return
    }

    if (req.method === 'GET' && pathname === '/api/notifications/outbox') {
      assertAdmin(req)
      const rows = await listOutbox({
        status: url.searchParams.get('status') || 'all',
        eventType: url.searchParams.get('eventType') || undefined,
        audienceType: url.searchParams.get('audienceType') || undefined,
        supplierId: parseIntOrNull(url.searchParams.get('supplierId')) || undefined,
        limit: parseIntOrNull(url.searchParams.get('limit')) || 200
      })
      sendJson(res, 200, { success: true, rows })
      return
    }

    if (req.method === 'POST' && pathname === '/api/notifications/outbox/process') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const result = await processNotificationOutbox(body || {})
      sendJson(res, 200, result)
      return
    }

    if (req.method === 'POST' && pathname === '/api/notifications/outbox/retry') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const result = await retryNotificationOutbox(body || {})
      sendJson(res, 200, result)
      return
    }

    if (req.method === 'POST' && pathname === '/api/notifications/broadcast') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const text = String(body?.text || '').trim()
      if (!text) { sendError(res, 400, 'text is required', 'VALIDATION_ERROR'); return }
      const ins = await pool.query(`
        INSERT INTO notification_outbox (channel, audience_type, event_type, supplier_id, payload_json, status)
        VALUES ('telegram', 'all_bot_users', 'custom_broadcast', NULL, $1::jsonb, 'pending')
        RETURNING id
      `, [JSON.stringify({ text })])
      sendJson(res, 200, { success: true, outboxId: Number(ins.rows[0].id) })
      return
    }

    if (req.method === 'POST' && (pathname === '/api/admin/catalog/replace' || pathname === '/api/catalog/replace-from-job')) {
      assertAdmin(req)
      const body = await readJsonBody(req)
      // jobId without items → load from web-mode jobs table
      const result = await replaceSupplierCatalog(body || {})
      sendJson(res, 200, { success: true, ...result })
      broadcast('catalog_changed', { supplierId: Number(result.supplierId) })
      broadcast('supplier_catalog_updated', {
        supplierId: Number(result.supplierId),
        supplierName: result.supplierName || null
      })
      return
    }

    if (req.method === 'GET' && pathname === '/api/catalog/items') {
      assertAdmin(req)
      const where = []
      const args = []
      let i = 1
      if (url.searchParams.get('supplierId')) {
        where.push(`ci.supplier_id = $${i++}`)
        args.push(Number(url.searchParams.get('supplierId')))
      }
      const statusFilter = url.searchParams.get('status')
      if (statusFilter) {
        where.push(`ci.status = $${i++}`)
        args.push(String(statusFilter))
      }
      if (url.searchParams.get('categoryName')) {
        where.push(`ci.category_name ILIKE $${i++}`)
        args.push(`%${String(url.searchParams.get('categoryName')).trim()}%`)
      }
      if (url.searchParams.get('search')) {
        where.push(`(ci.product_name ILIKE $${i} OR COALESCE(ci.product_code, '') ILIKE $${i + 1})`)
        const q = `%${String(url.searchParams.get('search')).trim()}%`
        args.push(q, q)
        i += 2
      }
      const limit = Math.max(1, Math.min(parseIntOrNull(url.searchParams.get('limit')) || 500, 10000))
      const offset = Math.max(0, parseIntOrNull(url.searchParams.get('offset')) || 0)
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const sql = `
        SELECT ci.*, s.name AS supplier_name
        FROM catalog_items ci
        JOIN suppliers s ON s.id = ci.supplier_id
        ${whereSql}
        ORDER BY ci.category_name ASC, ci.product_name ASC
        LIMIT ${limit} OFFSET ${offset}
      `
      const countSql = `SELECT COUNT(*)::int AS total FROM catalog_items ci ${whereSql}`

      // Агрегированные статы по всему поставщику (без фильтра по статусу/поиску)
      const supplierId = url.searchParams.get('supplierId')
      const statsWhere = supplierId ? `WHERE supplier_id = $1` : ''
      const statsArgs = supplierId ? [Number(supplierId)] : []
      const statsSql = `
        SELECT
          COUNT(*) FILTER (WHERE status = 'active')::int  AS active,
          COUNT(*) FILTER (WHERE status = 'hidden')::int  AS hidden,
          COUNT(*) FILTER (WHERE status = 'archived')::int AS archived,
          COALESCE(SUM(qty_available) FILTER (WHERE status = 'active'), 0)  AS total_qty_avail,
          COALESCE(SUM(GREATEST(0, qty_total - qty_available)) FILTER (WHERE status = 'active'), 0) AS total_reserved,
          COALESCE(SUM(amount_rub) FILTER (WHERE status = 'active'), 0)     AS total_amount
        FROM catalog_items ${statsWhere}
      `

      const [rows, countRes, statsRes] = await Promise.all([
        pool.query(sql, args),
        pool.query(countSql, args),
        pool.query(statsSql, statsArgs)
      ])
      const s = statsRes.rows[0]
      sendJson(res, 200, {
        success: true,
        items: rows.rows,
        total: countRes.rows[0].total,
        limit, offset,
        stats: {
          active:       s.active,
          hidden:       s.hidden,
          archived:     s.archived,
          totalQtyAvail: Number(s.total_qty_avail),
          totalReserved: Number(s.total_reserved),
          totalAmount:   Number(s.total_amount)
        }
      })
      return
    }

    const catalogItemStatus = pathname.match(/^\/api\/catalog\/items\/(\d+)\/status$/)
    if (req.method === 'POST' && catalogItemStatus) {
      assertAdmin(req)
      const itemId = Number(catalogItemStatus[1])
      const body = await readJsonBody(req)
      const status = String(body?.status || '').trim()
      if (!status) {
        sendError(res, 400, 'status is required', 'VALIDATION_ERROR')
        return
      }
      const upd = await pool.query(`
        UPDATE catalog_items
        SET status = $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING *
      `, [status, itemId])
      if (!upd.rowCount) {
        sendError(res, 404, 'catalog item not found', 'NOT_FOUND')
        return
      }
      sendJson(res, 200, { success: true, item: upd.rows[0] })
      broadcast('catalog_changed', { supplierId: Number(upd.rows[0].supplier_id) })
      return
    }

    // ── Settings ──────────────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/settings/get') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const keys = Array.isArray(body?.keys) ? body.keys : []
      const values = {}
      for (const key of keys) {
        const raw = await getSetting(key)
        if (key === 'anthropicApiKey') {
          values[key] = raw ? '***' : null
          values['hasApiKey'] = !!raw
        } else {
          values[key] = raw
        }
      }
      sendJson(res, 200, { success: true, values })
      return
    }

    if (req.method === 'POST' && pathname === '/api/settings/set') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const entries = Object.entries(body?.values || {})
      for (const [k, v] of entries) {
        await setSetting(k, v)
      }
      sendJson(res, 200, { success: true })
      return
    }

    if (req.method === 'GET' && pathname === '/api/settings/has-api-key') {
      assertAdmin(req)
      const raw = await getSetting('anthropicApiKey')
      sendJson(res, 200, { success: true, hasApiKey: !!raw })
      return
    }

    // ── Category cache ─────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/cache/stats') {
      assertAdmin(req)
      const supplierId = parseIntOrNull(url.searchParams.get('supplierId'))
      const where = supplierId ? `WHERE supplier_id = $1` : ``
      const args = supplierId ? [supplierId] : []
      const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM category_cache ${where}`, args)).rows[0].n
      const misc = (await pool.query(`SELECT COUNT(*)::int AS n FROM category_cache ${where ? where + ' AND' : 'WHERE'} category = 'Прочее'`, args)).rows[0].n
      const miscPercent = total > 0 ? Math.round((misc / total) * 100) : 0
      sendJson(res, 200, { success: true, total, misc, miscPercent })
      return
    }

    if (req.method === 'POST' && pathname === '/api/cache/clear') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const supplierId = parseIntOrNull(body?.supplierId)
      const res2 = supplierId
        ? await pool.query(`DELETE FROM category_cache WHERE supplier_id = $1`, [supplierId])
        : await pool.query(`DELETE FROM category_cache`)
      sendJson(res, 200, { success: true, cleared: res2.rowCount || 0 })
      return
    }

    if (req.method === 'POST' && pathname === '/api/cache/clear-misc') {
      assertAdmin(req)
      const body = await readJsonBody(req)
      const supplierId = parseIntOrNull(body?.supplierId)
      const res2 = supplierId
        ? await pool.query(`DELETE FROM category_cache WHERE supplier_id = $1 AND category = 'Прочее'`, [supplierId])
        : await pool.query(`DELETE FROM category_cache WHERE category = 'Прочее'`)
      sendJson(res, 200, { success: true, cleared: res2.rowCount || 0 })
      return
    }

    // ── Jobs ───────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/jobs') {
      assertAdmin(req)
      const supplierId = parseIntOrNull(url.searchParams.get('supplierId'))
      const limit = Math.max(1, Math.min(parseIntOrNull(url.searchParams.get('limit')) || 50, 200))
      const where = supplierId ? `WHERE j.supplier_id = $1` : ``
      const args = supplierId ? [supplierId] : []
      const rows = await pool.query(`
        SELECT j.id, j.supplier_id, j.original_filename, j.status,
               j.total_products, j.categorized_products, j.cache_hits,
               j.error_message, j.category_summary_json, j.created_at, j.completed_at,
               s.name AS supplier_name
        FROM jobs j LEFT JOIN suppliers s ON s.id = j.supplier_id
        ${where}
        ORDER BY j.created_at DESC LIMIT ${limit}
      `, args)
      sendJson(res, 200, { success: true, jobs: rows.rows })
      return
    }

    const jobById = pathname.match(/^\/api\/jobs\/(\d+)$/)
    if (req.method === 'GET' && jobById) {
      assertAdmin(req)
      const id = Number(jobById[1])
      const rows = await pool.query(`
        SELECT j.id, j.supplier_id, j.original_filename, j.status,
               j.total_products, j.categorized_products, j.cache_hits,
               j.error_message, j.category_summary_json, j.created_at, j.completed_at,
               s.name AS supplier_name
        FROM jobs j LEFT JOIN suppliers s ON s.id = j.supplier_id
        WHERE j.id = $1
      `, [id])
      if (!rows.rowCount) { sendError(res, 404, 'Job not found', 'NOT_FOUND'); return }
      sendJson(res, 200, { success: true, job: rows.rows[0] })
      return
    }

    const jobResult = pathname.match(/^\/api\/jobs\/(\d+)\/result$/)
    if (req.method === 'GET' && jobResult) {
      assertAdmin(req)
      const id = Number(jobResult[1])
      const rows = await pool.query(`SELECT result_data, original_filename, status FROM jobs WHERE id = $1`, [id])
      if (!rows.rowCount) { sendError(res, 404, 'Job not found', 'NOT_FOUND'); return }
      const job = rows.rows[0]
      if (job.status !== 'completed' || !job.result_data) {
        sendError(res, 409, 'Job result not ready', 'NOT_READY'); return
      }
      const name = (job.original_filename || 'result').replace(/\.xlsx?$/i, '') + '_categorized.xlsx'
      const buf = job.result_data
      res.writeHead(200, corsHeaders({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Content-Length': buf.length
      }))
      res.end(buf)
      return
    }

    const jobOriginal = pathname.match(/^\/api\/jobs\/(\d+)\/original$/)
    if (req.method === 'GET' && jobOriginal) {
      assertAdmin(req)
      const id = Number(jobOriginal[1])
      const rows = await pool.query(`SELECT original_data, original_filename FROM jobs WHERE id = $1`, [id])
      if (!rows.rowCount || !rows.rows[0].original_data) {
        sendError(res, 404, 'Original file not found', 'NOT_FOUND'); return
      }
      const job = rows.rows[0]
      const buf = job.original_data
      res.writeHead(200, corsHeaders({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.original_filename || 'original.xlsx')}`,
        'Content-Length': buf.length
      }))
      res.end(buf)
      return
    }

    // ── Ollama connectivity check (proxied — bypasses browser CORS) ─────
    if (req.method === 'GET' && pathname === '/api/ollama/check') {
      assertAdmin(req)
      const urlObj2 = new URL(req.url, 'http://localhost')
      const ollamaBase = String(urlObj2.searchParams.get('url') || 'http://localhost:11434').replace(/\/$/, '')
      const modelName = String(urlObj2.searchParams.get('model') || '')
      try {
        const tagsRes = await fetch(`${ollamaBase}/api/tags`, { signal: AbortSignal.timeout(5000) })
        if (!tagsRes.ok) { sendJson(res, 200, { success: false, error: `Ollama HTTP ${tagsRes.status}` }); return }
        const data = await tagsRes.json()
        const models = (data.models || []).map(m => m.name)
        const modelFound = modelName ? models.some(m => m === modelName || m.startsWith(modelName.replace(':latest', ''))) : true
        sendJson(res, 200, { success: true, models, modelFound })
      } catch (err) {
        sendJson(res, 200, { success: false, error: err.message })
      }
      return
    }

    // ── Categorization ─────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/categorization/start') {
      assertAdmin(req)
      const supplierId = parseIntOrNull(req.headers['x-supplier-id'])
      const filename = decodeURIComponent(req.headers['x-filename'] || 'upload.xlsx')
      const model = String(req.headers['x-model'] || 'claude-haiku-4-5-20251001')
      const batchSize = Number(req.headers['x-batch-size']) || 150
      const ollamaUrl = String(req.headers['x-ollama-url'] || '').trim()
      const taskId = String(req.headers['x-task-id'] || `web_${Date.now()}`)
      const supplierName = decodeURIComponent(req.headers['x-supplier-name'] || '')

      const fileBuffer = await readRawBody(req)
      if (!fileBuffer.length) { sendError(res, 400, 'Empty file body', 'VALIDATION_ERROR'); return }

      const ins = await pool.query(`
        INSERT INTO jobs (supplier_id, original_filename, status, original_data)
        VALUES ($1, $2, 'pending', $3)
        RETURNING id
      `, [supplierId, filename, fileBuffer])
      const jobId = Number(ins.rows[0].id)

      // Start async, don't await
      runCategorizationJob(jobId, fileBuffer, filename, supplierId, { model, batchSize, ollamaUrl, taskId, supplierName })

      sendJson(res, 200, { success: true, jobId, taskId: String(jobId) })
      return
    }

    const jobProgress = pathname.match(/^\/api\/categorization\/(\d+)\/progress$/)
    if (req.method === 'GET' && jobProgress) {
      const jobId = Number(jobProgress[1])
      const jobKey = String(jobId)

      // Check job exists
      const jobRow = await pool.query(`SELECT status, category_summary_json, total_products, cache_hits FROM jobs WHERE id = $1`, [jobId])
      if (!jobRow.rowCount) { sendError(res, 404, 'Job not found', 'NOT_FOUND'); return }

      const job = jobRow.rows[0]
      if (job.status === 'completed') {
        // Already done — send complete event immediately
        res.writeHead(200, corsHeaders({
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        }))
        res.write(`data: ${JSON.stringify({ type: 'complete', jobId, totalProducts: job.total_products, cacheHits: job.cache_hits, categorySummary: job.category_summary_json })}\n\n`)
        res.end()
        return
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        res.writeHead(200, corsHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }))
        res.write(`data: ${JSON.stringify({ type: 'error', jobId, error: 'Job ' + job.status })}\n\n`)
        res.end()
        return
      }

      // Attach SSE client
      const entry = runningJobs.get(jobKey)
      if (!entry) {
        // Job is "processing" in DB but not in memory — server restarted mid-job
        res.writeHead(200, corsHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }))
        res.write(`data: ${JSON.stringify({ type: 'error', jobId, error: 'Задача прервана: сервер был перезапущен' })}\n\n`)
        res.end()
        return
      }
      res.writeHead(200, corsHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      }))
      res.write(`data: ${JSON.stringify({ type: 'connected', jobId })}\n\n`)
      entry.sseClients.add(res)
      req.on('close', () => { entry.sseClients.delete(res) })
      return
    }

    const jobCancel = pathname.match(/^\/api\/categorization\/(\d+)\/cancel$/)
    if (req.method === 'POST' && jobCancel) {
      assertAdmin(req)
      const jobId = Number(jobCancel[1])
      const entry = runningJobs.get(String(jobId))
      if (entry) {
        entry.abort.abort()
      }
      await pool.query(`UPDATE jobs SET status='cancelled', completed_at=CURRENT_TIMESTAMP WHERE id=$1 AND status IN ('pending','processing')`, [jobId])
      sendJson(res, 200, { success: true })
      return
    }

    // ── Static CRM frontend ────────────────────────────────
    if (req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/miniapp')) {
      const filePath = pathname === '/' || !path.extname(pathname)
        ? path.join(DIST_DIR, 'index.html')
        : path.join(DIST_DIR, pathname)
      // Security: prevent path traversal
      if (!filePath.startsWith(DIST_DIR)) {
        sendError(res, 403, 'Forbidden', 'FORBIDDEN'); return
      }
      await serveStaticFile(res, filePath, guessMime(filePath))
      return
    }

    sendError(res, 404, 'Route not found', 'ROUTE_NOT_FOUND')
  } catch (err) {
    const c = err.statusCode ? { status: err.statusCode, code: err.code || 'API_ERROR', message: err.message } : classifyError(err)
    sendError(res, c.status, c.message, c.code)
  }
}

async function main() {
  await ensureSchema()
  // Clean up jobs stuck in pending/processing from a previous server session
  await pool.query(`
    UPDATE jobs SET status='failed', error_message='Server restarted while job was running', completed_at=CURRENT_TIMESTAMP
    WHERE status IN ('pending', 'processing')
  `)
  const server = http.createServer((req, res) => { handleRequest(req, res) })
  server.timeout = 60000
  server.keepAliveTimeout = 30000
  const stopNotificationWorker = startNotificationWorker()
  const stopAutoCancelScheduler = startAutoCancelScheduler()
  const ping = setInterval(() => {
    for (const c of sseClients) {
      try {
        c.res.write('event: ping\n')
        c.res.write(`data: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`)
      } catch (_) {
        sseClients.delete(c)
      }
    }
  }, 15_000)
  if (typeof ping.unref === 'function') ping.unref()

  server.listen(PORT, HOST, () => {
    console.log(`[backend] listening on http://${HOST}:${PORT}`)
  })

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    clearInterval(ping)
    stopNotificationWorker()
    stopAutoCancelScheduler()
    for (const c of sseClients) {
      try {
        c.res.end()
      } catch (_) {
        // ignore
      }
    }
    sseClients.clear()
    server.close(() => {})
    await pool.end()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('[backend] startup failed:', err)
  process.exit(1)
})
