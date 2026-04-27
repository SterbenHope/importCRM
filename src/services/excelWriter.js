const ExcelJS = require('exceljs')
const fs = require('fs')
const path = require('path')
const { CATEGORIES, CATEGORY_NAMES, CATEGORY_SHEET_MAP } = require('./categories')

const HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FF4472C4' }
}

const HEADER_FONT = {
  bold: true,
  color: { argb: 'FFFFFFFF' },
  name: 'Segoe UI',
  size: 10
}

const DATA_FONT = {
  name: 'Segoe UI',
  size: 10
}

const BORDER_STYLE = {
  top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
  right: { style: 'thin', color: { argb: 'FFD9D9D9' } }
}

/**
 * Стилизовать строку заголовка
 */
function styleHeaderRow(row, colCount) {
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c)
    cell.fill = HEADER_FILL
    cell.font = HEADER_FONT
    cell.border = BORDER_STYLE
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
  }
  row.height = 30
}

/**
 * Генерация выходного Excel-файла с категоризированными товарами
 *
 * @param {Map<string, Array>} categorized - Категория → массив товаров
 * @param {Object} supplierInfo - { name, inn }
 * @returns {Promise<Buffer>} - .xlsx buffer
 */
async function generateOutputExcel(categorized, supplierInfo) {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'CRM Import'
  workbook.created = new Date()

  // ========== Лист "СВОДКА" ==========
  const summarySheet = workbook.addWorksheet('СВОДКА')

  // Заголовок компании
  summarySheet.mergeCells('A1:F1')
  const titleCell = summarySheet.getCell('A1')
  titleCell.value = `${supplierInfo.name || 'Компания'}  ИНН ${supplierInfo.inn || ''}`
  titleCell.font = { bold: true, size: 14, name: 'Segoe UI' }
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' }
  summarySheet.getRow(1).height = 35

  // Пустая строка
  summarySheet.getRow(2).height = 10

  // Заголовки таблицы сводки
  const summaryHeaders = ['Категория', 'Кол-во товаров', 'Сумма']
  const summaryHeaderRow = summarySheet.getRow(3)
  summaryHeaders.forEach((h, i) => {
    summaryHeaderRow.getCell(i + 1).value = h
  })
  styleHeaderRow(summaryHeaderRow, summaryHeaders.length)

  summarySheet.getColumn(1).width = 45
  summarySheet.getColumn(2).width = 20
  summarySheet.getColumn(3).width = 20

  // Данные сводки
  let totalProducts = 0
  let totalAmount = 0
  let rowIdx = 4

  for (const cat of CATEGORIES) {
    const products = categorized.get(cat.name) || []
    if (products.length === 0) continue

    const catAmount = products.reduce((sum, p) => sum + (p.amount || 0), 0)
    totalProducts += products.length
    totalAmount += catAmount

    const row = summarySheet.getRow(rowIdx)
    row.getCell(1).value = cat.name
    row.getCell(1).font = DATA_FONT
    row.getCell(2).value = products.length
    row.getCell(2).font = DATA_FONT
    row.getCell(2).alignment = { horizontal: 'center' }
    row.getCell(3).value = Math.round(catAmount * 100) / 100
    row.getCell(3).font = DATA_FONT
    row.getCell(3).numFmt = '#,##0.00'

    for (let c = 1; c <= 3; c++) {
      row.getCell(c).border = BORDER_STYLE
    }

    rowIdx++
  }

  // Итого
  const totalRow = summarySheet.getRow(rowIdx)
  totalRow.getCell(1).value = 'ИТОГО'
  totalRow.getCell(1).font = { ...DATA_FONT, bold: true }
  totalRow.getCell(2).value = totalProducts
  totalRow.getCell(2).font = { ...DATA_FONT, bold: true }
  totalRow.getCell(2).alignment = { horizontal: 'center' }
  totalRow.getCell(3).value = Math.round(totalAmount * 100) / 100
  totalRow.getCell(3).font = { ...DATA_FONT, bold: true }
  totalRow.getCell(3).numFmt = '#,##0.00'
  for (let c = 1; c <= 3; c++) {
    totalRow.getCell(c).border = BORDER_STYLE
    totalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
  }

  // ========== Скрытый лист для Data Validation ==========
  const dvSheet = workbook.addWorksheet('_categories')
  dvSheet.state = 'veryHidden'
  CATEGORY_NAMES.forEach((name, i) => {
    dvSheet.getCell(i + 1, 1).value = name
  })
  // Именованный диапазон для выпадающего списка
  workbook.definedNames.add(
    `'_categories'!$A$1:$A$${CATEGORY_NAMES.length}`,
    'CategoryList'
  )

  // ========== Листы по категориям ==========
  for (const cat of CATEGORIES) {
    const products = categorized.get(cat.name) || []
    if (products.length === 0) continue

    const sheet = workbook.addWorksheet(cat.sheet_name)

    // Заголовки: №, Наименование, Код, Количество, Цена, Сумма, Категория, Примечание
    const colHeaders = ['№', 'Наименование', 'Код', 'Количество', 'Цена', 'Сумма', 'Категория', 'Примечание']
    const headerRow = sheet.getRow(1)
    colHeaders.forEach((h, i) => {
      headerRow.getCell(i + 1).value = h
    })
    styleHeaderRow(headerRow, colHeaders.length)

    // Ширина столбцов
    sheet.getColumn(1).width = 8    // №
    sheet.getColumn(2).width = 55   // Наименование
    sheet.getColumn(3).width = 18   // Код
    sheet.getColumn(4).width = 14   // Количество
    sheet.getColumn(5).width = 14   // Цена
    sheet.getColumn(6).width = 16   // Сумма
    sheet.getColumn(7).width = 35   // Категория
    sheet.getColumn(8).width = 25   // Примечание

    // Проверить есть ли хоть одно непустое примечание в этой категории
    const hasNotes = products.some(p => p.note)

    // Данные
    products.forEach((product, i) => {
      const row = sheet.getRow(i + 2)

      row.getCell(1).value = product.originalRow || product.rowNumber  // Номер СТРОКИ в исходном файле (для сопоставления менеджером)
      row.getCell(2).value = product.name
      row.getCell(3).value = product.code || ''
      row.getCell(4).value = Number(product.qty) || 0
      row.getCell(5).value = Number(product.price) || 0
      row.getCell(6).value = Number(product.amount) || 0
      row.getCell(7).value = cat.name  // Текущая категория
      row.getCell(8).value = product.note || ''

      // Стилизация
      for (let c = 1; c <= 8; c++) {
        const cell = row.getCell(c)
        cell.font = DATA_FONT
        cell.border = BORDER_STYLE
      }
      row.getCell(1).alignment = { horizontal: 'center' }
      row.getCell(4).numFmt = '#,##0'
      row.getCell(5).numFmt = '#,##0.00'
      row.getCell(6).numFmt = '#,##0.00'

      // Подсветка строки если есть примечание
      if (product.note) {
        row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CC' } }
      }
    })

    // Data Validation на колонке "Категория" (G) — выпадающий список из именованного диапазона
    for (let r = 2; r <= products.length + 1; r++) {
      sheet.getCell(r, 7).dataValidation = {
        type: 'list',
        allowBlank: false,
        formulae: ['CategoryList'],
        showErrorMessage: true,
        errorTitle: 'Ошибка',
        error: 'Выберите категорию из списка'
      }
    }

    // Автофильтр
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: products.length + 1, column: 8 }
    }

    // Закрепить заголовок
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
  }

  // ========== Лист "ИНСТРУКЦИЯ" ==========
  const helpSheet = workbook.addWorksheet('ИНСТРУКЦИЯ')
  helpSheet.getColumn(1).width = 100
  const instructions = [
    'Как изменить категорию товара:',
    '',
    'Вариант 1 — Вручную:',
    '1. Перейдите на лист с категорией товара',
    '2. Найдите товар в таблице',
    '3. В столбце "Категория" (G) нажмите на ячейку',
    '4. Выберите новую категорию из выпадающего списка',
    '5. Вырежьте строку (Ctrl+X) и вставьте на нужный лист',
    '',
    'Вариант 2 — Автоматическое перемещение (VBA макрос):',
    '1. Сохраните файл как .xlsm (Файл → Сохранить как → Тип файла: .xlsm)',
    '2. Включите макросы, если Excel спросит',
    '3. Нажмите Alt+F11 (открытие редактора VBA)',
    '4. Insert → Module',
    '5. Вставьте модульный код из файла VBA_MACRO.bas',
    '6. Откройте объект ThisWorkbook и вставьте блок THISWORKBOOK из VBA_MACRO.bas',
    '7. Закройте редактор VBA (Alt+Q)',
    '8. Теперь смена категории автоматически перемещает строку на нужный лист',
    '',
    'Если авто не нужно: запустите AddContextMenu (Alt+F8 → AddContextMenu → Run) один раз',
    'и используйте правый клик → "Переместить товар".'
  ]
  instructions.forEach((text, i) => {
    const cell = helpSheet.getCell(i + 1, 1)
    cell.value = text
    cell.font = i === 0
      ? { bold: true, size: 12, name: 'Segoe UI' }
      : text.startsWith('Вариант')
        ? { bold: true, size: 11, name: 'Segoe UI' }
        : { size: 10, name: 'Segoe UI' }
  })

  // ========== Лист "VBA_МАКРОС" (код макроса для копирования) ==========
  let vbaMacroCode = ''
  try {
    // Dev: src/services/../assets/  Production: resources/assets/
    let vbaPath = path.join(__dirname, '..', 'assets', 'VBA_MACRO.bas')
    if (!fs.existsSync(vbaPath) && process.resourcesPath) {
      vbaPath = path.join(process.resourcesPath, 'assets', 'VBA_MACRO.bas')
    }
    vbaMacroCode = fs.readFileSync(vbaPath, 'utf8')
  } catch (e) {
    vbaMacroCode = '(Файл макроса не найден. Обратитесь к администратору.)'
  }

  const vbaSheet = workbook.addWorksheet('VBA_МАКРОС')
  vbaSheet.getColumn(1).width = 120
  const vbaLines = vbaMacroCode.split('\n')
  vbaLines.forEach((line, i) => {
    const cell = vbaSheet.getCell(i + 1, 1)
    cell.value = line
    cell.font = { name: 'Consolas', size: 10 }
  })

  // Генерация буфера
  const buffer = await workbook.xlsx.writeBuffer()
  return Buffer.from(buffer)
}

module.exports = { generateOutputExcel }
