'use strict'

require('dotenv').config({ path: require('path').join(__dirname, '.env') })

const https = require('https')
const fs = require('fs')
const path = require('path')

const TELEGRAM_API_HOST = 'api.telegram.org'

const BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim()
const API_BASE = String(process.env.BACKEND_API_BASE || 'http://127.0.0.1:8788').trim().replace(/\/+$/, '')
const MINIAPP_URL_BASE = String(process.env.TELEGRAM_MINIAPP_URL || `${API_BASE}/miniapp`).trim()
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || '')
    .split(/[,\n; ]+/)
    .map((v) => v.trim())
    .filter(Boolean)
)
const POLL_DELAY_MS = Math.max(1000, Math.min(Number(process.env.TELEGRAM_BOT_POLL_DELAY_MS || 2500), 60_000))
const LONG_POLL_TIMEOUT_SEC = Math.max(0, Math.min(Number(process.env.TELEGRAM_BOT_LONG_POLL_TIMEOUT_SEC || 20), 50))
const STATE_FILE = String(process.env.TELEGRAM_BOT_STATE_FILE || path.resolve(__dirname, '.telegram-bot-state.json'))

if (!BOT_TOKEN) {
  console.error('[telegram-bot] TELEGRAM_BOT_TOKEN is required')
  process.exit(1)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8')
    const json = JSON.parse(raw)
    const offset = Number(json?.offset)
    if (Number.isInteger(offset) && offset >= 0) return offset
  } catch (_) {
    // ignore
  }
  return null
}

function saveState(offset) {
  if (!Number.isInteger(offset) || offset < 0) return
  const dir = path.dirname(STATE_FILE)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify({ offset, savedAt: new Date().toISOString() }, null, 2), 'utf8')
}

function parseCommand(text) {
  const value = String(text || '').trim()
  if (!value.startsWith('/')) return null
  const firstSpace = value.indexOf(' ')
  const commandPart = firstSpace === -1 ? value.slice(1) : value.slice(1, firstSpace)
  const argsText = firstSpace === -1 ? '' : value.slice(firstSpace + 1).trim()
  const command = String(commandPart || '').split('@')[0].toLowerCase()
  if (!command) return null
  return { command, argsText }
}

function parseOrderId(argsText) {
  const id = Number(String(argsText || '').trim().split(/\s+/)[0])
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('Укажите номер заказа: /cancel 123')
  }
  return id
}

function formatMoney(value) {
  return `${Number(value || 0).toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })} ₽`
}

function formatDateTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function orderStatusLabel(status) {
  const map = {
    reserved: 'Резерв',
    awaiting_payment: 'Ожидает оплату',
    payment_proof_sent: 'Оплата на проверке',
    paid_confirmed: 'Оплата подтверждена',
    cancelled_by_client: 'Отменен клиентом',
    cancelled_by_manager: 'Отменен менеджером',
    expired: 'Истек срок оплаты'
  }
  return map[String(status || '').trim()] || String(status || 'unknown')
}

function buildMiniAppUrl(telegramUserId) {
  const base = String(MINIAPP_URL_BASE || '').trim()
  if (!base) return null
  try {
    const url = new URL(base)
    if (!/^https?:$/i.test(url.protocol)) return null
    if (telegramUserId && !url.searchParams.has('tgUserId')) {
      url.searchParams.set('tgUserId', String(telegramUserId))
    }
    return url.toString()
  } catch (_) {
    return null
  }
}

function telegramApiRequest(method, payload = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = https.request({
      hostname: TELEGRAM_API_HOST,
      port: 443,
      method: 'POST',
      path: `/bot${BOT_TOKEN}/${method}`,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 35_000
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed = {}
        try {
          parsed = raw ? JSON.parse(raw) : {}
        } catch (_) {
          reject(new Error(`Telegram ${method} invalid JSON response`))
          return
        }
        if (res.statusCode >= 200 && res.statusCode < 300 && parsed.ok) {
          resolve(parsed.result)
          return
        }
        reject(new Error(`Telegram ${method} failed (${res.statusCode}): ${parsed.description || raw || 'unknown'}`))
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Telegram ${method} timeout`)))
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

function tgSend(chatId, text, options = {}) {
  const payload = {
    chat_id: String(chatId),
    text: String(text || '').slice(0, 3900),
    disable_web_page_preview: true
  }
  if (options?.reply_markup) payload.reply_markup = options.reply_markup
  return telegramApiRequest('sendMessage', payload)
}

function tgGetUpdates(offset) {
  const payload = {
    timeout: LONG_POLL_TIMEOUT_SEC,
    allowed_updates: ['message']
  }
  if (offset != null) payload.offset = offset
  return telegramApiRequest('getUpdates', payload)
}

async function backendRequest(pathname, { method = 'GET', body } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(`${API_BASE}${pathname}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data?.success) {
      throw new Error(data?.error || `Backend ${method} ${pathname} failed (${response.status})`)
    }
    return data
  } finally {
    clearTimeout(timer)
  }
}

async function ensureProfileFromTelegram(message) {
  const userId = String(message?.from?.id || '').trim()
  if (!userId) throw new Error('telegram user id is missing')
  const username = message?.from?.username ? String(message.from.username).trim() : null
  const fullName = [message?.from?.first_name, message?.from?.last_name]
    .filter(Boolean)
    .join(' ')
    .trim() || `User ${userId}`
  const chatId = String(message?.chat?.id || '').trim() || null
  await backendRequest('/api/customers/upsert', {
    method: 'POST',
    body: {
      telegramUserId: userId,
      telegramUsername: username,
      telegramChatId: chatId,
      fullName
    }
  })
}

function isUserAllowed(userId) {
  if (!ALLOWED_USER_IDS.size) return true
  return ALLOWED_USER_IDS.has(String(userId || '').trim())
}

async function handleCommand(message) {
  const chatId = message?.chat?.id
  const telegramUserId = String(message?.from?.id || '').trim()
  if (!chatId || !telegramUserId) return

  if (!isUserAllowed(telegramUserId)) {
    await tgSend(chatId, 'Доступ к боту ограничен. Обратитесь к менеджеру.')
    return
  }

  const parsed = parseCommand(message?.text || '')
  if (!parsed) return

  await ensureProfileFromTelegram(message)

  const miniAppUrl = buildMiniAppUrl(telegramUserId)

  if (parsed.command === 'start') {
    const text = [
      '👋 Добро пожаловать в систему оптовых закупок!',
      '',
      '📱 Как пользоваться:',
      '1. Заполните профиль: /setprofile ФИО | Компания | ИНН',
      '2. Откройте Mini App (кнопка ниже) — там каталог товаров',
      '3. Выберите поставщика, добавьте товары в корзину',
      '4. Оформите заявку — менеджер получит уведомление',
      '5. После подтверждения менеджером — оплатите заказ до 18:00 МСК',
      '',
      '📋 Команды бота:',
      '/miniapp — открыть каталог (Mini App)',
      '/profile — посмотреть свой профиль',
      '/setprofile ФИО | Компания | ИНН — заполнить профиль',
      '/orders — список ваших заказов',
      '/paid 123 — отметить оплату заказа',
      '/cancel 123 — отменить заказ',
      '/help — справка по командам'
    ].join('\n')
    const replyMarkup = miniAppUrl
      ? { inline_keyboard: [[{ text: '🛒 Открыть каталог', web_app: { url: miniAppUrl } }]] }
      : undefined
    await tgSend(chatId, text, { reply_markup: replyMarkup })
    return
  }

  if (parsed.command === 'help') {
    await tgSend(chatId, [
      '📋 Команды бота:',
      '',
      '/miniapp — открыть каталог (Mini App)',
      '/profile — посмотреть свой профиль',
      '/setprofile ФИО | Компания | ИНН — заполнить профиль',
      '/orders — список ваших заказов',
      '/paid 123 — отметить оплату заказа',
      '/cancel 123 — отменить заказ',
      '',
      'Для оформления заказа откройте Mini App — /miniapp'
    ].join('\n'))
    return
  }

  if (parsed.command === 'miniapp') {
    if (!miniAppUrl) {
      await tgSend(chatId, 'Mini App URL не настроен на сервере.')
      return
    }
    await tgSend(chatId, `Mini App: ${miniAppUrl}`, {
      reply_markup: {
        inline_keyboard: [[{ text: 'Открыть Mini App', web_app: { url: miniAppUrl } }]]
      }
    })
    return
  }

  if (parsed.command === 'profile') {
    const profile = await backendRequest(`/api/customers/${encodeURIComponent(telegramUserId)}`)
    const data = profile?.data || null
    if (!data?.customer) {
      await tgSend(chatId, 'Профиль еще не заполнен. Используйте /setprofile')
      return
    }
    const company = Array.isArray(data.companies) && data.companies.length
      ? (data.companies.find((c) => c.is_default) || data.companies[0])
      : null
    await tgSend(chatId, [
      `ФИО: ${data.customer.full_name || '—'}`,
      `Компания: ${company?.company_name || '—'}`,
      `ИНН: ${company?.inn || '—'}`
    ].join('\n'))
    return
  }

  if (parsed.command === 'setprofile') {
    const parts = String(parsed.argsText || '').split('|').map((v) => v.trim()).filter(Boolean)
    if (parts.length < 3) {
      throw new Error('Формат: /setprofile ФИО | Компания | ИНН')
    }
    const [fullName, companyName, companyInn] = parts
    await backendRequest('/api/customers/upsert', {
      method: 'POST',
      body: {
        telegramUserId,
        telegramUsername: message?.from?.username || null,
        telegramChatId: String(chatId),
        fullName,
        companyName,
        companyInn
      }
    })
    await tgSend(chatId, 'Профиль обновлен.')
    return
  }

  if (parsed.command === 'orders') {
    const response = await backendRequest(`/api/customers/${encodeURIComponent(telegramUserId)}/orders?limit=10`)
    const orders = Array.isArray(response?.orders) ? response.orders : []
    if (!orders.length) {
      await tgSend(chatId, 'У вас пока нет заказов.')
      return
    }
    const lines = orders.slice(0, 10).map((order) => (
      `#${order.id} · ${orderStatusLabel(order.status)} · ${formatMoney(order.total_amount_rub)} · ${formatDateTime(order.created_at)}`
    ))
    await tgSend(chatId, `Ваши заказы:\n${lines.join('\n')}`)
    return
  }

  if (parsed.command === 'cancel') {
    const orderId = parseOrderId(parsed.argsText)
    await backendRequest(`/api/customers/${encodeURIComponent(telegramUserId)}/orders/${orderId}/cancel`, {
      method: 'POST',
      body: { cancelReason: 'cancelled_from_telegram_bot' }
    })
    await tgSend(chatId, `Заказ #${orderId} отменен.`)
    return
  }

  if (parsed.command === 'paid') {
    const orderId = parseOrderId(parsed.argsText)
    await backendRequest(`/api/customers/${encodeURIComponent(telegramUserId)}/orders/${orderId}/payment-proof`, {
      method: 'POST',
      body: {
        proofComment: 'paid_from_telegram_bot',
        proofReference: 'telegram_bot'
      }
    })
    await tgSend(chatId, `Оплата по заказу #${orderId} отправлена на проверку менеджеру.`)
    return
  }

  await tgSend(chatId, 'Неизвестная команда. Используйте /help')
}

async function loop() {
  let offset = loadState()
  console.log('[telegram-bot] started')
  console.log(`[telegram-bot] api base: ${API_BASE}`)
  console.log(`[telegram-bot] miniapp: ${MINIAPP_URL_BASE || '(not set)'}`)

  while (true) {
    try {
      const updates = await tgGetUpdates(offset)
      if (Array.isArray(updates) && updates.length) {
        for (const update of updates) {
          if (Number.isInteger(update?.update_id)) {
            const next = update.update_id + 1
            if (!Number.isInteger(offset) || next > offset) {
              offset = next
            }
          }
          if (update?.message?.text) {
            try {
              await handleCommand(update.message)
            } catch (err) {
              const chatId = update?.message?.chat?.id
              console.error('[telegram-bot] command error:', err)
              if (chatId) {
                const msg = String(err.message || '')
                let userMsg = 'Произошла ошибка, попробуйте позже.'
                if (msg.includes('not found') || msg.includes('не найден')) userMsg = 'Заказ не найден.'
                else if (msg.includes('ACCESS_DENIED') || msg.includes('does not belong')) userMsg = 'Этот заказ вам не принадлежит.'
                else if (msg.includes('cannot be cancelled') || msg.includes('cannot cancel')) userMsg = 'Этот заказ нельзя отменить в текущем статусе.'
                else if (msg.includes('invalid order') || msg.includes('orderId')) userMsg = 'Укажите номер заказа. Пример: /cancel 123'
                await tgSend(chatId, userMsg).catch(() => {})
              }
            }
          }
        }
        if (Number.isInteger(offset)) saveState(offset)
      }
    } catch (err) {
      console.error('[telegram-bot] poll error:', err.message || err)
      if (String(err.message || '').includes('409')) {
        console.error('[telegram-bot] conflict: another instance is running, exiting')
        process.exit(1)
      }
      if (String(err.message || '').includes('429')) {
        const backoffMs = Math.min(60000, POLL_DELAY_MS * Math.pow(2, 4))
        console.error(`[telegram-bot] rate limited, backing off ${backoffMs}ms`)
        await sleep(backoffMs)
        continue
      }
    }

    await sleep(POLL_DELAY_MS)
  }
}

loop().catch((err) => {
  console.error('[telegram-bot] fatal:', err)
  process.exit(1)
})

