const test = require('node:test')
const assert = require('node:assert/strict')
const ExcelJS = require('exceljs')

const { normalizeProductName, hashProductName, buildPrompt } = require('../src/services/claudeApi')
const { CATEGORIES, CATEGORY_NAMES } = require('../src/services/categories')
const { parseInputExcel } = require('../src/services/excelParser')
const { generateOutputExcel } = require('../src/services/excelWriter')

function createCategorizedMap() {
  const map = new Map()
  for (const name of CATEGORY_NAMES) {
    map.set(name, [])
  }
  return map
}

test('normalizeProductName trims, uppercases, and collapses spaces', () => {
  const input = '  кабель   usb  '
  const normalized = normalizeProductName(input)
  assert.equal(normalized, 'КАБЕЛЬ USB')
})

test('hashProductName is stable for equivalent names', () => {
  const a = hashProductName('Кабель USB')
  const b = hashProductName('  кабель    usb  ')
  assert.equal(a, b)
})

test('buildPrompt includes all rows and strict JSON instructions', () => {
  const batch = [
    { rowNumber: 1, code: 'A1', name: 'Кабель USB' },
    { rowNumber: 2, code: 'B2', name: 'Краска белая' }
  ]
  const prompt = buildPrompt(batch)
  assert.ok(prompt.includes('ТОВАРЫ (2 шт.)'))
  assert.ok(prompt.includes('[#1] [A1] Кабель USB'))
  assert.ok(prompt.includes('[#2] [B2] Краска белая'))
  assert.ok(prompt.includes('РОВНО 2 элементов'))
  assert.ok(prompt.includes('Только JSON'))
})

test('categories list looks complete', () => {
  assert.equal(CATEGORIES.length, 23)
  assert.ok(CATEGORY_NAMES.includes('Прочее'))
  const last = CATEGORIES[CATEGORIES.length - 1]
  assert.equal(last.name, 'Прочее')
  assert.equal(last.sheet_name, 'Прочее')
})

test('parseInputExcel detects headers and parses products', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')

  ws.addRow(['Код', 'Наименование', 'Ед.', 'Кол-во', 'Сумма'])
  ws.addRow(['A1', 'Кабель USB', 'шт', 2, 100])
  ws.addRow(['B2', 'Краска белая', 'л', 1, 250])
  ws.addRow(['', '', '', '', ''])

  const buffer = await wb.xlsx.writeBuffer()
  const result = await parseInputExcel(Buffer.from(buffer))

  assert.equal(result.products.length, 2)
  assert.equal(result.products[0].rowNumber, 1)
  assert.equal(result.products[0].originalRow, 2)
  assert.equal(result.products[0].name, 'Кабель USB')
  assert.equal(result.products[1].code, 'B2')
  assert.equal(result.columns.nameCol > 0, true)
})

test('generateOutputExcel creates summary and category sheets', async () => {
  const categorized = createCategorizedMap()
  categorized.get('Стройматериалы').push({
    rowNumber: 1,
    name: 'Краска белая',
    unit: 'л',
    code: 'B2',
    qty: 1,
    amount: 250,
    category: 'Стройматериалы'
  })

  const buffer = await generateOutputExcel(categorized, { name: 'Тест', inn: '1234567890' })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer)

  const summary = wb.getWorksheet('СВОДКА')
  assert.ok(summary)

  const categorySheet = wb.getWorksheet('Стройматериалы')
  assert.ok(categorySheet)

  const otherSheet = wb.getWorksheet('Прочее')
  assert.equal(otherSheet, undefined)

  const hidden = wb.getWorksheet('_categories')
  assert.ok(hidden)
  assert.equal(hidden.state, 'veryHidden')
})
