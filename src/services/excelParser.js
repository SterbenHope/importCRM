const ExcelJS = require('exceljs')
const XLSX = require('xlsx')

/**
 * Extract a plain string from an ExcelJS cell.
 * Handles: plain values, formula cells { formula, result }, rich text { richText: [...] }.
 */
function getCellText(cell) {
  const val = cell.value
  if (val === null || val === undefined) return ''
  if (typeof val === 'object') {
    if (val.result !== undefined) return String(val.result).trim()      // formula cell
    if (Array.isArray(val.richText)) return val.richText.map(r => r.text || '').join('').trim()
    if (val.text !== undefined) return String(val.text).trim()          // hyperlink cell
  }
  return String(val).trim()
}

/**
 * Extract a numeric value from an ExcelJS cell (handles formula cells).
 */
function getCellNumber(cell) {
  const val = cell.value
  if (val === null || val === undefined) return 0
  if (typeof val === 'object' && val.result !== undefined) return parseFloat(val.result) || 0
  return parseFloat(val) || 0
}

/**
 * Parse unit multiplier from strings like "100 шт" → { multiplier: 100, baseUnit: "шт" }.
 * Used to normalize pack quantities to per-unit quantities.
 */
function parseUnitMultiplier(unit) {
  if (!unit) return { multiplier: 1, baseUnit: '' }
  const m = unit.match(/^(\d+)\s+(.+)$/)
  if (m && parseInt(m[1]) > 1) {
    return { multiplier: parseInt(m[1]), baseUnit: m[2].trim() }
  }
  return { multiplier: 1, baseUnit: unit }
}

const NAME_KEYWORDS = [
  'наименование', 'название', 'товар', 'продукт', 'номенклатура',
  'описание', 'name', 'product', 'item', 'description'
]
const CODE_KEYWORDS = ['код', 'артикул', 'code', 'sku', 'арт']
const UNIT_KEYWORDS = ['ед.', 'единица', 'ед', 'unit', 'изм']
const QTY_KEYWORDS = ['кол-во', 'количество', 'qty', 'шт', 'count']
const AMOUNT_KEYWORDS = ['сумма', 'стоимость', 'amount', 'total', 'итого']
const PRICE_KEYWORDS = ['цена', 'price', 'стоим./ед', 'цена/ед', 'цена ед']

// Более строгий набор ключевых слов для определения строки заголовка.
// Исключает короткие/неоднозначные подстроки ('шт', 'арт', 'ед'),
// которые могут встречаться внутри обычных слов в данных товаров.
const HEADER_DETECT_KEYWORDS = [
  'наименование', 'название', 'номенклатура', 'продукт', 'товар', 'описание',
  'name', 'product', 'description',
  'артикул', 'код', 'code', 'sku',
  'единица', 'unit', 'изм',
  'кол-во', 'количество', 'qty', 'count',
  'сумма', 'стоимость', 'amount', 'total', 'итого',
  'цена', 'price'
]

const UNIT_VALUES = ['шт', 'кг', 'г', 'л', 'мл', 'м', 'м2', 'м3', 'уп', 'пар', 'рул', 'компл', 'упак', 'set', 'pcs', 'kg', 'pc']

/**
 * Найти индекс столбца по ключевым словам в заголовке
 */
function findColumn(headers, keywords) {
  for (const h of headers) {
    const lower = h.value.toLowerCase()
    if (keywords.some(kw => lower.includes(kw))) {
      return h.col
    }
  }
  return null
}

/**
 * Найти строку заголовка (может быть не первой).
 * В 1С-выгрузках бывает двухуровневый заголовок: первая строка — «Склад / Количество / Сумма»,
 * а вторая — «Номенклатура / Единица / Код / Количество / Сумма».
 * Чтобы выбрать нужную, ищем строку с НАИБОЛЬШИМ числом совпадений ключевых слов.
 * Возвращает 0 если заголовок не обнаружен (файл без шапки).
 */
function findHeaderRow(sheet, maxRows = 15) {
  let bestRow = 1
  let bestCount = 0

  for (let r = 1; r <= Math.min(sheet.rowCount, maxRows); r++) {
    const row = sheet.getRow(r)
    let matchCount = 0
    const seenVals = new Set()
    row.eachCell((cell) => {
      const val = getCellText(cell).toLowerCase()
      // Считаем каждое уникальное значение один раз (слитые ячейки дублируют значение)
      if (val && !seenVals.has(val) && HEADER_DETECT_KEYWORDS.some(kw => val.includes(kw))) {
        matchCount++
        seenVals.add(val)
      }
    })
    if (matchCount > bestCount) {
      bestCount = matchCount
      bestRow = r
    }
  }

  // Возвращаем 0 если строка заголовка не найдена
  return bestCount >= 2 ? bestRow : 0
}

/**
 * Определить столбцы по содержимому данных (для файлов без строки заголовка).
 * Анализирует значения первых maxRows строк.
 */
function detectColumnsByContent(sheet, maxRows = 20) {
  const colData = {}

  const sampleEnd = Math.min(sheet.rowCount, maxRows)
  for (let r = 1; r <= sampleEnd; r++) {
    const row = sheet.getRow(r)
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      if (!colData[col]) colData[col] = { texts: [], nums: [], codeCount: 0, unitCount: 0 }
      const text = getCellText(cell)
      const num = getCellNumber(cell)
      if (text) {
        colData[col].texts.push(text)
        // 1С код: формат ДД-ДДXXXX (напр. 00-00141090)
        if (/^\d{2}-\d{2}\d+$/.test(text)) colData[col].codeCount++
        if (UNIT_VALUES.includes(text.toLowerCase())) colData[col].unitCount++
      }
      if (num > 0) colData[col].nums.push(num)
    })
  }

  const cols = Object.keys(colData).map(Number).sort((a, b) => a - b)

  let nameCol = null, codeCol = null, unitCol = null, qtyCol = null, amountCol = null, priceCol = null

  // Столбец кода: наибольшая доля значений в формате 1С-кода
  let bestCodeRatio = 0.4 // порог 40%
  for (const col of cols) {
    const d = colData[col]
    if (d.texts.length === 0) continue
    const ratio = d.codeCount / d.texts.length
    if (ratio > bestCodeRatio) {
      bestCodeRatio = ratio
      codeCol = col
    }
  }

  // Столбец единицы измерения: высокая доля значений из списка единиц
  for (const col of cols) {
    if (col === codeCol) continue
    const d = colData[col]
    if (d.texts.length === 0) continue
    const ratio = d.unitCount / d.texts.length
    if (ratio > 0.4) {
      unitCol = col
      break
    }
  }

  // Столбец наименования: наибольшая средняя длина текста (исключая код и единицу)
  let bestAvgLen = 5 // минимальный порог
  for (const col of cols) {
    if (col === codeCol || col === unitCol) continue
    const d = colData[col]
    if (d.texts.length === 0) continue
    const avg = d.texts.reduce((s, t) => s + t.length, 0) / d.texts.length
    if (avg > bestAvgLen) {
      bestAvgLen = avg
      nameCol = col
    }
  }

  // Числовые столбцы: сортируем по среднему значению
  const numCols = cols
    .filter(col => col !== codeCol && col !== nameCol && col !== unitCol)
    .filter(col => {
      const d = colData[col]
      return d.nums.length > 0 && d.nums.length >= d.texts.length * 0.4
    })
    .map(col => {
      const nums = colData[col].nums
      const avg = nums.reduce((s, n) => s + n, 0) / nums.length
      return { col, avg }
    })
    .sort((a, b) => a.avg - b.avg)

  // Наименьшее среднее = количество, наибольшее = сумма, среднее = цена
  if (numCols.length >= 1) qtyCol = numCols[0].col
  if (numCols.length >= 2) amountCol = numCols[numCols.length - 1].col
  if (numCols.length >= 3) priceCol = numCols[1].col

  return { nameCol, codeCol, unitCol, qtyCol, amountCol, priceCol }
}

/**
 * Парсинг Excel-файла. Извлекает товары с порядковыми номерами.
 *
 * @param {Buffer} buffer - Содержимое Excel-файла
 * @returns {Promise<{products: Array, headers: Array, headerRow: number}>}
 */
function buildSheetFromSheetJS(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellHTML: false })
  const wsName = wb.SheetNames[0]
  if (!wsName) throw new Error('Файл пуст или не содержит данных')
  const ws = wb.Sheets[wsName]
  const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true })
  const colCount = data.reduce((max, row) => Math.max(max, row.length), 0)
  return {
    rowCount: data.length,
    columnCount: colCount,
    getRow: (rowNum) => {
      const rowData = data[rowNum - 1] || []
      const makeCell = (v) => ({ value: (v === undefined || v === '') ? null : v })
      return {
        cellCount: rowData.length,
        getCell: (col) => makeCell(rowData[col - 1]),
        eachCell: (optsOrCb, cb) => {
          const callback = typeof optsOrCb === 'function' ? optsOrCb : cb
          rowData.forEach((v, i) => {
            if (v !== null && v !== undefined && v !== '') {
              callback(makeCell(v), i + 1)
            }
          })
        }
      }
    }
  }
}

/**
 * Определить, что файл — это МОСКА «Оборотно-сальдовая ведомость по счёту 41».
 * Признак: где-то в первых 10 строках встречается текст «Оборотно-сальдовая» или
 * во второй колонке стоит маркер «БУ» / «Кол.» (показатели бухучёта).
 */
function isMoskaFormat(sheet) {
  const probe = Math.min(sheet.rowCount, 12)
  let hasOsv = false
  let buCount = 0
  let kolCount = 0
  for (let r = 1; r <= probe; r++) {
    const row = sheet.getRow(r)
    for (let c = 1; c <= Math.min(8, sheet.columnCount || 8); c++) {
      const v = getCellText(row.getCell(c)).toLowerCase()
      if (v.includes('оборотно-сальдов')) hasOsv = true
      if (v === 'бу') buCount++
      if (v === 'кол.') kolCount++
    }
  }
  return hasOsv && buCount > 0 && kolCount > 0
}

/**
 * Парсер для МОСКА. Структура:
 *   Строка N:   col1 = наименование, col2 = "БУ", col3 = сумма (Дебет на начало)
 *   Строка N+1: col1 = null,         col2 = "Кол.", col3 = количество
 * Пропускаются:
 *   - заголовки таблицы (col2 == 'Показа-тели', 'Дебет' и т.п.)
 *   - строка счёта "41" (общий итог по счёту)
 *   - строка "Итого"
 *   - префиксные группировочные коды формата [A-Z]{2,4}\d+ (DLRU0019499, TKRU4552764)
 */
function parseMoskaFormat(sheet) {
  const products = []
  let orderNum = 1
  // Колонки: 1 = Номенклатура, 2 = Показатели (БУ/Кол.), 3 = Сальдо нач. Дебет
  const NAME_COL = 1
  const KIND_COL = 2
  const VALUE_COL = 3

  // Проверка: наименование товара или групповой/служебный заголовок
  function isGroupCodeOrTotal(name) {
    if (!name) return true
    const t = name.trim()
    if (/^(итого|всего|total)$/i.test(t)) return true
    if (/^41$/.test(t)) return true                 // счёт
    if (/^[A-Z]{2,4}\d{4,}$/i.test(t)) return true  // префиксный код товарной группы
    return false
  }

  // Проходим парами строк, ищем «БУ» в KIND_COL
  for (let r = 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r)
    const kind = getCellText(row.getCell(KIND_COL)).toLowerCase()
    if (kind !== 'бу') continue

    const name = getCellText(row.getCell(NAME_COL))
    if (!name) continue
    if (isGroupCodeOrTotal(name)) continue

    const amount = getCellNumber(row.getCell(VALUE_COL))
    // qty в следующей строке, та же колонка
    let qty = 0
    if (r + 1 <= sheet.rowCount) {
      const next = sheet.getRow(r + 1)
      const nextKind = getCellText(next.getCell(KIND_COL)).toLowerCase()
      if (nextKind === 'кол.') qty = getCellNumber(next.getCell(VALUE_COL))
    }
    if (qty <= 0 && amount <= 0) continue

    const price = qty > 0 ? amount / qty : 0
    products.push({
      rowNumber: orderNum++,
      originalRow: r,
      name,
      unit: 'шт',
      code: '',
      qty,
      amount,
      price,
      note: ''
    })
  }

  if (products.length === 0) {
    throw new Error('МОСКА: не найдены товары в формате «Оборотно-сальдовая ведомость»')
  }

  return {
    products,
    headers: ['Номенклатура', 'Показатели', 'Сумма'],
    headerRow: 7,
    columns: { nameCol: NAME_COL, codeCol: null, unitCol: null, qtyCol: VALUE_COL, amountCol: VALUE_COL, priceCol: null }
  }
}

async function parseInputExcel(buffer) {
  let sheet
  try {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buffer)
    sheet = workbook.worksheets[0]
    // ExcelJS на .xls (старый CFB-формат) и некоторых других файлах возвращает workbook без листов и БЕЗ ошибки.
    // В таком случае нужно явно переключиться на SheetJS-fallback.
    if (!sheet || sheet.rowCount < 1) {
      throw new Error('ExcelJS returned empty workbook')
    }
  } catch (excelJsErr) {
    console.warn('[excelParser] ExcelJS failed, falling back to SheetJS:', excelJsErr.message)
    sheet = buildSheetFromSheetJS(buffer)
  }

  if (!sheet || sheet.rowCount < 1) {
    throw new Error('Файл пуст или не содержит данных')
  }

  // Особый формат: МОСКА «Оборотно-сальдовая ведомость» — 2 строки на товар
  if (isMoskaFormat(sheet)) {
    return parseMoskaFormat(sheet)
  }

  // Найти строку заголовка (0 = заголовок не обнаружен)
  const headerRowNum = findHeaderRow(sheet)

  let nameCol, codeCol, unitCol, qtyCol, amountCol, priceCol
  let firstDataRow
  let rawHeaders = []

  if (headerRowNum === 0) {
    // Файл без строки заголовка — определяем столбцы по содержимому
    const detected = detectColumnsByContent(sheet)
    nameCol = detected.nameCol
    codeCol = detected.codeCol
    unitCol = detected.unitCol
    qtyCol = detected.qtyCol
    amountCol = detected.amountCol
    priceCol = detected.priceCol
    firstDataRow = 1
  } else {
    // Извлечь заголовки из найденной строки
    const headerRow = sheet.getRow(headerRowNum)
    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const value = getCellText(cell)
      if (value) rawHeaders.push({ col: colNumber, value })
    })

    if (rawHeaders.length === 0) {
      throw new Error('Не удалось определить заголовки таблицы')
    }

    nameCol = findColumn(rawHeaders, NAME_KEYWORDS)
    codeCol = findColumn(rawHeaders, CODE_KEYWORDS)
    unitCol = findColumn(rawHeaders, UNIT_KEYWORDS)
    qtyCol = findColumn(rawHeaders, QTY_KEYWORDS)
    amountCol = findColumn(rawHeaders, AMOUNT_KEYWORDS)
    priceCol = findColumn(rawHeaders, PRICE_KEYWORDS)
    firstDataRow = headerRowNum + 1

    // Двух/трёхуровневая шапка 1С: в одной строке указаны Количество/Сумма,
    // в соседней — Номенклатура/Единица/Код. Пробуем дочитать недостающие колонки
    // из строк вокруг headerRow (±2). Если нашли в строке НИЖЕ headerRow — сдвигаем firstDataRow.
    const hasAllKeyCols = () => nameCol && codeCol && unitCol && qtyCol && amountCol
    if (!hasAllKeyCols()) {
      for (const offset of [-1, 1, -2, 2]) {
        const r = headerRowNum + offset
        if (r < 1 || r > sheet.rowCount) continue
        const extra = []
        sheet.getRow(r).eachCell({ includeEmpty: false }, (cell, colNumber) => {
          const value = getCellText(cell)
          if (value) extra.push({ col: colNumber, value })
        })
        if (extra.length === 0) continue
        let found = false
        if (!nameCol)   { const c = findColumn(extra, NAME_KEYWORDS);   if (c) { nameCol = c;   found = true } }
        if (!codeCol)   { const c = findColumn(extra, CODE_KEYWORDS);   if (c) { codeCol = c;   found = true } }
        if (!unitCol)   { const c = findColumn(extra, UNIT_KEYWORDS);   if (c) { unitCol = c;   found = true } }
        if (!qtyCol)    { const c = findColumn(extra, QTY_KEYWORDS);    if (c) { qtyCol = c;    found = true } }
        if (!amountCol) { const c = findColumn(extra, AMOUNT_KEYWORDS); if (c) { amountCol = c; found = true } }
        if (!priceCol)  { const c = findColumn(extra, PRICE_KEYWORDS);  if (c) { priceCol = c;  found = true } }
        // Если нашли колонки в строке НИЖЕ headerRow — шапка двух/трёхуровневая, данные начинаются ещё ниже.
        if (found && offset > 0 && r + 1 > firstDataRow) firstDataRow = r + 1
        if (hasAllKeyCols()) break
      }
    }

    // Оптовый путь / Фастекс: заголовок "Номенклатура.Код" попадает в ту же колонку что и
    // "Номенклатура" (merged-ячейки). Код — в отдельной строке, не колонке. Сбрасываем
    // codeCol чтобы name не попал в поле code при обработке товарных строк.
    if (codeCol !== null && codeCol === nameCol) codeCol = null

    // Fallback для столбца наименования: самый длинный средний текст
    if (!nameCol) {
      const colLengths = {}
      for (const h of rawHeaders) { colLengths[h.col] = 0 }
      const sampleEnd = Math.min(sheet.rowCount, firstDataRow + 20)
      let sampleCount = 0
      for (let r = firstDataRow; r <= sampleEnd; r++) {
        const row = sheet.getRow(r)
        sampleCount++
        for (const h of rawHeaders) {
          const val = getCellText(row.getCell(h.col))
          colLengths[h.col] += val.length
        }
      }
      if (sampleCount > 0) {
        const sorted = Object.entries(colLengths).sort(([, a], [, b]) => b - a)
        nameCol = parseInt(sorted[0][0])
      }
    }
  }

  if (!nameCol) {
    throw new Error('Не удалось определить столбец с наименованием товара')
  }

  // Паттерны для распознавания секционных строк 1С (примечание к товарам)
  // primary — заменяет текущую секцию; secondary — добавляется к primary
  const NOTE_SKIP_RE = /^(общая|итого|всего|total|subtotal)\b/i
  const NOTE_PATTERNS = [
    { re: /маркировк.*20%|20%.*маркировк/i,  label: 'Маркировка 20%',      type: 'primary' },
    { re: /маркировк.*10%|10%.*маркировк/i,  label: 'Маркировка 10%',      type: 'primary' },
    { re: /маркировк|маркирован/i,            label: 'Маркировка',          type: 'primary' },
    { re: /прослеж/i,                         label: 'Прослежка',           type: 'primary' },
    { re: /^основн/i,                         label: 'Основной склад',      type: 'primary' },
    { re: /понижен/i,                         label: 'Пониженная ставка',   type: 'secondary' },
  ]
  function detectSectionNote(text) {
    if (NOTE_SKIP_RE.test(text)) return null
    for (const p of NOTE_PATTERNS) {
      if (p.re.test(text)) return p
    }
    return null
  }

  // Извлечь товары
  const products = []
  let orderNum = 1
  let currentNotePrimary = ''  // текущая первичная секция (Маркировка, Прослежка, Основной склад)
  let currentNote = ''         // итоговое примечание (primary [+ secondary])

  for (let r = firstDataRow; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r)
    const name = getCellText(row.getCell(nameCol))

    // Пропустить пустые строки
    if (!name) continue

    // Пропустить строки-разделители (только цифры или слишком короткие)
    if (name.length < 3 && !/[a-zA-Zа-яА-Я]/.test(name)) continue

    // Пропустить строки-итоги из 1С ("Итого", "Всего", "Итого по складу" и т.д.)
    if (/^(итого|всего|total|subtotal)\b/i.test(name)) continue

    // Читаем числовые значения ДО проверки Оптового пути — нужно для детекции секции
    const code = codeCol ? getCellText(row.getCell(codeCol)) : ''
    const qty = qtyCol ? getCellNumber(row.getCell(qtyCol)) : 0
    const amount = amountCol ? getCellNumber(row.getCell(amountCol)) : 0
    const price = priceCol ? getCellNumber(row.getCell(priceCol)) : 0

    // Обнаружить секционные строки 1С и обновить текущее примечание.
    // Делается ДО проверки Оптового пути, т.к. в ExcelJS слитые ячейки дублируют
    // значение (nameCol === unitCol), и строка-секция была бы пропущена раньше.
    if ((qtyCol || amountCol) && qty === 0) {
      const section = detectSectionNote(name)
      if (section) {
        if (section.type === 'primary') {
          currentNotePrimary = section.label
          currentNote = section.label
        } else {
          // secondary — добавляем к первичной секции
          currentNote = currentNotePrimary
            ? currentNotePrimary + ', ' + section.label
            : section.label
        }
      }
    }

    // Формат "Оптовый путь": ГТД и код-строки имеют одинаковое значение в nameCol и unitCol.
    // Строка с кодом (формат 00-XXXXXXXX) сохраняется как код предыдущего товара.
    if (unitCol) {
      const unitVal = getCellText(row.getCell(unitCol))
      if (unitVal && unitVal === name) {
        // Если это 1С-код и у последнего товара ещё нет кода — присвоить
        if (/^\d{2}-\d+$/.test(name) && products.length > 0 && !products[products.length - 1].code) {
          products[products.length - 1].code = name
        }
        // Строка ГТД или кода — пропустить
        continue
      }
    }

    // Пропустить строки-заголовки групп из 1С (только если столбцы qty/amount определены):
    // вариант A: нет кода, нет количества, но есть накопленная сумма (напр. "Итого по складу")
    if ((qtyCol || amountCol) && !code && qty === 0 && amount > 0) continue
    // вариант B: нет ни количества, ни суммы, ни цены — чистый заголовок-разделитель (напр. "Основной склад")
    if ((qtyCol || amountCol) && qty === 0 && amount === 0 && price === 0) continue
    // вариант C: 1С-строка группы склада — код совпадает с наименованием и количество ноль
    if (qtyCol && qty === 0 && code && code === name) continue

    // Нормализуем единицу и количество: "100 шт" → multiplier=100, qty в штуках
    const rawUnit = unitCol ? getCellText(row.getCell(unitCol)) : ''
    const { multiplier, baseUnit } = parseUnitMultiplier(rawUnit)
    const actualQty = multiplier > 1 ? Math.round(qty * multiplier * 100) / 100 : qty

    const product = {
      rowNumber: orderNum,
      originalRow: r,
      name,
      unit: baseUnit,
      code,
      qty: actualQty,
      amount,
      price,
      note: currentNote
    }

    // Если цена не найдена в столбце, но есть количество и сумма — вычислить
    if (product.price === 0 && actualQty > 0 && product.amount > 0) {
      product.price = product.amount / actualQty
    }

    products.push(product)
    orderNum++
  }

  if (products.length === 0) {
    throw new Error('Файл не содержит товаров')
  }

  return {
    products,
    headers: rawHeaders.map(h => h.value),
    headerRow: headerRowNum,
    columns: { nameCol, codeCol, unitCol, qtyCol, amountCol, priceCol }
  }
}

module.exports = { parseInputExcel }
