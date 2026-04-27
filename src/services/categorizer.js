const { classifyBatch, hashProductName } = require('./claudeApi')
const { CATEGORY_NAMES } = require('./categories')

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function chunkArray(arr, size) {
  const chunks = []
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size))
  }
  return chunks
}

function normalizeResultsForBatch(batch, results) {
  const batchRows = new Set(batch.map(p => p.rowNumber))
  const rowByOrdinal = new Map(batch.map((p, idx) => [idx + 1, p.rowNumber]))
  const deduped = new Map()

  for (const item of results || []) {
    const directRow = Number(item?.row ?? item?.rowNumber ?? item?.r)
    const ordinal = Number(item?.n ?? item?.index ?? item?.idx)

    let resolvedRow = null
    if (Number.isFinite(directRow) && batchRows.has(directRow)) {
      resolvedRow = directRow
    } else if (Number.isFinite(ordinal) && rowByOrdinal.has(ordinal)) {
      // Claude sometimes returns row=1..N inside the batch.
      // Fallback to ordinal mapping to preserve full coverage.
      resolvedRow = rowByOrdinal.get(ordinal)
    }

    if (!Number.isFinite(resolvedRow)) continue
    deduped.set(resolvedRow, { ...item, row: resolvedRow })
  }

  const missing = []
  for (const product of batch) {
    if (!deduped.has(product.rowNumber)) {
      missing.push(product.rowNumber)
    }
  }

  return { results: Array.from(deduped.values()), missing }
}

function shouldSplitOnError(err) {
  const message = (err?.message || '').toLowerCase()
  return (
    message.includes('max_tokens') ||
    message.includes('json') ||
    message.includes('обрезан') ||
    message.includes('incomplete_results')
  )
}

/**
 * Определяет задержку перед повторной попыткой по типу ошибки.
 * - rate_limit: 60с, 120с (ждём пока API восстановится)
 * - connection/network: 15с, 30с
 * - прочие (JSON, токены): 2с, 4с
 */
function getRetryDelay(err, attempt) {
  const msg = (err?.message || '').toLowerCase()
  if (msg.includes('rate limit') || msg.includes('rate_limit') || msg.includes('429')) {
    return attempt * 60000
  }
  if (msg.includes('connection error') || msg.includes('network') ||
      msg.includes('econnreset') || msg.includes('etimedout') || msg.includes('fetch')) {
    return attempt * 15000
  }
  return Math.pow(2, attempt) * 1000
}

async function classifyBatchWithRecovery(apiKey, batch, model, depth = 2, ollamaUrl = null) {
  let results
  try {
    results = await classifyBatch(apiKey, batch, model, ollamaUrl)
  } catch (err) {
    if (depth > 0 && batch.length > 1 && shouldSplitOnError(err)) {
      const mid = Math.ceil(batch.length / 2)
      const left = await classifyBatchWithRecovery(apiKey, batch.slice(0, mid), model, depth - 1, ollamaUrl)
      const right = await classifyBatchWithRecovery(apiKey, batch.slice(mid), model, depth - 1, ollamaUrl)
      return [...left, ...right]
    }
    throw err
  }

  const normalized = normalizeResultsForBatch(batch, results)
  if (normalized.missing.length === 0) {
    return normalized.results
  }

  if (depth > 0 && batch.length > 1) {
    const mid = Math.ceil(batch.length / 2)
    const left = await classifyBatchWithRecovery(apiKey, batch.slice(0, mid), model, depth - 1, ollamaUrl)
    const right = await classifyBatchWithRecovery(apiKey, batch.slice(mid), model, depth - 1, ollamaUrl)
    return [...left, ...right]
  }

  const preview = normalized.missing.slice(0, 10).join(', ')
  throw new Error(
    `INCOMPLETE_RESULTS: missing ${normalized.missing.length}/${batch.length} rows` +
    (preview ? ` [${preview}${normalized.missing.length > 10 ? ', ...' : ''}]` : '')
  )
}

/**
 * Параллельная обработка батчей с ограничением concurrency.
 * При падении одного воркера — остальные прекращают брать новые батчи.
 */
async function processWithConcurrency(batches, handler, concurrency = 3) {
  const results = new Array(batches.length)
  let nextIdx = 0
  let aborted = false
  let firstError = null

  async function worker() {
    while (nextIdx < batches.length && !aborted) {
      const idx = nextIdx++
      results[idx] = await handler(batches[idx], idx)
    }
  }

  const workerPromises = []
  for (let i = 0; i < Math.min(concurrency, batches.length); i++) {
    workerPromises.push(
      worker().catch(err => {
        aborted = true
        if (!firstError) firstError = err
      })
    )
  }

  await Promise.all(workerPromises)
  if (firstError) throw firstError
  return results
}

/**
 * Основная функция категоризации файла
 */
async function categorizeProducts({
  products,
  apiKey,
  model = 'claude-haiku-4-5-20251001',
  ollamaUrl = null,
  batchSize = 150,
  concurrency = 3,
  cacheOps,
  onProgress,
  signal
}) {
  const categorized = new Map()
  CATEGORY_NAMES.forEach(cat => categorized.set(cat, []))

  let cacheHits = 0
  const uncached = []

  // Шаг 1: Проверка кэша
  for (const product of products) {
    if (signal?.aborted) throw new Error('Операция отменена')

    const hash = hashProductName(product.name)
    const cachedCategory = cacheOps?.lookup(hash)

    if (cachedCategory && CATEGORY_NAMES.includes(cachedCategory)) {
      cacheHits++
      categorized.get(cachedCategory).push({ ...product, category: cachedCategory })
    } else {
      uncached.push({ ...product, _hash: hash })
    }
  }

  const batches = chunkArray(uncached, batchSize)

  onProgress?.({
    phase: 'cache',
    total: products.length,
    cacheHits,
    remaining: uncached.length,
    categorized: cacheHits,
    batchesDone: 0,
    batchesTotal: batches.length
  })

  if (uncached.length === 0) {
    for (const [, prods] of categorized) {
      prods.sort((a, b) => a.rowNumber - b.rowNumber)
    }
    return { categorized, cacheHits, total: products.length }
  }

  // Шаг 2: Параллельная обработка батчей
  let batchesDone = 0
  let categorizedCount = cacheHits
  // Максимум попыток: больше для Claude (сетевые сбои редки, но надо пережить),
  // меньше для Ollama (каждая попытка занимает несколько минут).
  const maxAttempts = ollamaUrl ? 3 : 5

  onProgress?.({
    phase: 'categorizing',
    total: products.length,
    cacheHits,
    categorized: categorizedCount,
    batchesDone: 0,
    batchesTotal: batches.length
  })

  await processWithConcurrency(batches, async (batch, bIdx) => {
    if (signal?.aborted) throw new Error('Операция отменена')

    let attempt = 0
    let lastError = null

    while (attempt < maxAttempts) {
      try {
        if (signal?.aborted) throw new Error('Операция отменена')

        const results = await classifyBatchWithRecovery(apiKey, batch, model, 2, ollamaUrl)
        const productByRow = new Map(batch.map(p => [p.rowNumber, p]))
        const seenRows = new Set()

        // Собираем результаты локально — в categorized пишем только после
        // полной проверки, чтобы при retry не было дублей
        const localItems = []

        for (const result of results) {
          const row = Number(result.row)
          if (!Number.isFinite(row)) continue
          if (seenRows.has(row)) continue
          const product = productByRow.get(row)
          if (!product) continue

          seenRows.add(row)
          const category = CATEGORY_NAMES.includes(result.cat) ? result.cat : 'Прочее'
          localItems.push({ product, category })
        }

        if (seenRows.size !== batch.length) {
          const missing = batch
            .filter(p => !seenRows.has(p.rowNumber))
            .map(p => p.rowNumber)
          const preview = missing.slice(0, 10).join(', ')
          throw new Error(
            `INCOMPLETE_RESULTS: missing ${missing.length}/${batch.length} rows` +
            (preview ? ` [${preview}${missing.length > 10 ? ', ...' : ''}]` : '')
          )
        }

        // Всё ок — фиксируем в общий map и кэш
        for (const { product, category } of localItems) {
          categorized.get(category).push({ ...product, category })
          cacheOps?.store(product._hash, product.name, category)
        }

        batchesDone++
        categorizedCount += batch.length

        onProgress?.({
          phase: 'categorizing',
          total: products.length,
          cacheHits,
          categorized: categorizedCount,
          batchesDone,
          batchesTotal: batches.length
        })

        return // успех
      } catch (err) {
        lastError = err
        if (err.message === 'Операция отменена') throw err
        attempt++
        if (attempt < maxAttempts) {
          await delay(getRetryDelay(err, attempt))
        }
      }
    }

    throw new Error(
      `Ошибка пакета ${bIdx + 1}/${batches.length}: ${lastError?.message || 'Неизвестная ошибка'}`
    )
  }, concurrency)

  // Сортировка
  for (const [, prods] of categorized) {
    prods.sort((a, b) => a.rowNumber - b.rowNumber)
  }

  // Удалить _hash
  for (const [cat, prods] of categorized) {
    categorized.set(cat, prods.map(({ _hash, ...rest }) => rest))
  }

  return { categorized, cacheHits, total: products.length }
}

module.exports = {
  categorizeProducts,
  normalizeResultsForBatch
}
