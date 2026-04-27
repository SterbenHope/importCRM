/**
 * Скрипт генерации VBA-шаблона
 *
 * Программная генерация .xlsm с VBA невозможна без предварительного
 * vbaProject.bin — Microsoft использует проприетарный бинарный формат.
 *
 * Этот скрипт создаёт инструкцию для ручного добавления VBA-макроса:
 * 1. Генерирует файл VBA_MACRO.bas с кодом макроса
 * 2. Пользователь может открыть .xlsx в Excel → Alt+F11 → вставить модуль
 *
 * Основной функционал (Data Validation dropdown) работает без VBA.
 */

const fs = require('fs')
const path = require('path')
const { CATEGORIES } = require('../src/services/categories')

const categoryMapLines = CATEGORIES.map(
  c => `    categorySheetMap.Add "${c.name}", "${c.sheet_name}"`
).join('\n')

const VBA_CODE = `
Option Explicit

' ====================================================
' МОДУЛЬ (вставить в обычный Module)
' ====================================================
' Как установить:
' 1. Откройте файл результата (.xlsx) в Excel
' 2. Сохраните как .xlsm (с поддержкой макросов)
' 3. Включите макросы, если Excel спросит
' 4. Нажмите Alt+F11 (редактор VBA)
' 5. Insert → Module
' 6. Вставьте ЭТОТ МОДУЛЬНЫЙ КОД
' 7. (Опционально) добавьте авто-перемещение — см. ниже блок THISWORKBOOK
' 8. Для ручного режима запустите макрос AddContextMenu один раз (Alt+F8)
' ====================================================

Public Function FindHeaderColumn(ByVal ws As Worksheet, ByVal headerText As String) As Long
    Dim lastCol As Long
    Dim c As Long
    Dim val As String

    lastCol = ws.Cells(1, ws.Columns.Count).End(xlToLeft).Column
    For c = 1 To lastCol
        val = Trim(CStr(ws.Cells(1, c).Value))
        If LCase(val) = LCase(headerText) Then
            FindHeaderColumn = c
            Exit Function
        End If
    Next c

    FindHeaderColumn = 0
End Function

Public Sub MoveProductRow(ByVal ws As Worksheet, ByVal currentRow As Long, Optional ByVal silent As Boolean = False)
    Dim targetCategory As String
    Dim targetSheet As Worksheet
    Dim lastRow As Long
    Dim rowNumber As Variant
    Dim insertRow As Long
    Dim categoryCol As Long
    Dim orderCol As Long
    Dim colCount As Long
    Dim oldScreenUpdating As Boolean

    On Error GoTo CleanUp

    ' Нельзя перемещать с листов СВОДКА / _categories / ИНСТРУКЦИЯ
    If ws.Name = "СВОДКА" Or ws.Name = "_categories" Or ws.Name = "ИНСТРУКЦИЯ" Then
        If Not silent Then MsgBox "Перемещение с этого листа невозможно.", vbExclamation
        Exit Sub
    End If

    If currentRow <= 1 Then
        If Not silent Then MsgBox "Выберите строку с товаром (не заголовок).", vbExclamation
        Exit Sub
    End If

    categoryCol = FindHeaderColumn(ws, "Категория")
    If categoryCol = 0 Then categoryCol = 7

    orderCol = FindHeaderColumn(ws, "№")
    If orderCol = 0 Then orderCol = 1

    targetCategory = Trim(CStr(ws.Cells(currentRow, categoryCol).Value))
    If targetCategory = "" Then
        If Not silent Then MsgBox "Укажите категорию в столбце 'Категория'.", vbExclamation
        Exit Sub
    End If

    Dim categorySheetMap As Object
    Set categorySheetMap = CreateObject("Scripting.Dictionary")

    ' Маппинг категория -> имя листа
${categoryMapLines}

    If Not categorySheetMap.Exists(targetCategory) Then
        MsgBox "Неизвестная категория: " & targetCategory, vbExclamation
        Exit Sub
    End If

    Dim targetSheetName As String
    targetSheetName = categorySheetMap(targetCategory)

    If targetSheetName = ws.Name Then
        If Not silent Then MsgBox "Товар уже в этой категории.", vbInformation
        Exit Sub
    End If

    oldScreenUpdating = Application.ScreenUpdating
    Application.ScreenUpdating = False

    ' Находим или создаём целевой лист
    On Error Resume Next
    Set targetSheet = ThisWorkbook.Worksheets(targetSheetName)
    On Error GoTo 0

    If targetSheet Is Nothing Then
        ' Создаём лист
        Set targetSheet = ThisWorkbook.Worksheets.Add(After:=ThisWorkbook.Worksheets(ThisWorkbook.Worksheets.Count))
        targetSheet.Name = targetSheetName

        ' Копируем заголовок
        ws.Rows(1).Copy targetSheet.Rows(1)
    End If

    ' Находим последнюю строку на целевом листе
    lastRow = targetSheet.Cells(targetSheet.Rows.Count, 2).End(xlUp).Row + 1

    rowNumber = ws.Cells(currentRow, orderCol).Value
    insertRow = lastRow

    If IsNumeric(rowNumber) Then
        Dim r As Long
        For r = 2 To lastRow - 1
            If IsNumeric(targetSheet.Cells(r, orderCol).Value) Then
                If targetSheet.Cells(r, orderCol).Value > rowNumber Then
                    insertRow = r
                    Exit For
                End If
            End If
        Next r
    End If

    ' Вставляем строку, если не в конец
    If insertRow < lastRow Then
        targetSheet.Rows(insertRow).Insert Shift:=xlDown
    End If

    ' Копируем данные
    colCount = ws.Cells(1, ws.Columns.Count).End(xlToLeft).Column
    Dim c As Long
    For c = 1 To colCount
        targetSheet.Cells(insertRow, c).Value = ws.Cells(currentRow, c).Value
        targetSheet.Cells(insertRow, c).NumberFormat = ws.Cells(currentRow, c).NumberFormat
    Next c

    ' Удаляем исходную строку
    ws.Rows(currentRow).Delete Shift:=xlUp

    If Not silent Then MsgBox "Товар перемещён в '" & targetSheetName & "'", vbInformation

CleanUp:
    Application.ScreenUpdating = oldScreenUpdating
End Sub

Public Sub MoveProduct()
    Dim ws As Worksheet
    Set ws = ActiveSheet

    Dim currentRow As Long
    currentRow = ActiveCell.Row

    MoveProductRow ws, currentRow, False
End Sub

' Контекстное меню (выполнить один раз для добавления пункта меню)
Public Sub AddContextMenu()
    Dim cControl As CommandBarControl

    ' Удаляем старый пункт, если есть
    On Error Resume Next
    Application.CommandBars("Cell").Controls("Переместить товар").Delete
    On Error GoTo 0

    Set cControl = Application.CommandBars("Cell").Controls.Add( _
        Type:=msoControlButton, _
        Before:=1, _
        Temporary:=True)

    With cControl
        .Caption = "Переместить товар"
        .OnAction = "MoveProduct"
        .FaceId = 270
    End With

    MsgBox "Пункт меню добавлен. Правый клик по строке > 'Переместить товар'", vbInformation
End Sub

' ====================================================
' THISWORKBOOK (вставить в объект ThisWorkbook)
' ====================================================
' Автоматическое перемещение при изменении колонки «Категория»
' ВАЖНО: этот блок нужно вставить в ThisWorkbook, а не в Module.

Private Sub Workbook_SheetChange(ByVal Sh As Object, ByVal Target As Range)
    Dim oldEvents As Boolean
    On Error GoTo CleanUp

    If Target.CountLarge > 1 Then Exit Sub

    Dim ws As Worksheet
    Set ws = Sh

    If ws.Name = "СВОДКА" Or ws.Name = "_categories" Or ws.Name = "ИНСТРУКЦИЯ" Then Exit Sub

    Dim categoryCol As Long
    categoryCol = FindHeaderColumn(ws, "Категория")
    If categoryCol = 0 Then categoryCol = 7

    If Target.Column <> categoryCol Then Exit Sub
    If Target.Row <= 1 Then Exit Sub
    If Trim(CStr(Target.Value)) = "" Then Exit Sub

    oldEvents = Application.EnableEvents
    Application.EnableEvents = False
    MoveProductRow ws, Target.Row, True

CleanUp:
    Application.EnableEvents = oldEvents
End Sub
`.trim()

// Записываем VBA-код в файл
const outputDir = path.join(__dirname, '..', 'src', 'assets')
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true })
}

const vbaPath = path.join(outputDir, 'VBA_MACRO.bas')
fs.writeFileSync(vbaPath, VBA_CODE, 'utf-8')

console.log('VBA macro code written to:', vbaPath)
console.log('')
console.log('Инструкция для пользователя:')
console.log('1. Откройте результирующий .xlsx в Excel')
console.log('2. Сохраните как .xlsm и включите макросы')
console.log('3. Alt+F11 → Insert → Module → вставьте код из VBA_MACRO.bas (модульный блок)')
console.log('4. Для автопереноса: откройте объект ThisWorkbook и вставьте блок THISWORKBOOK из файла')
console.log('5. Для ручного режима: запустите AddContextMenu (Alt+F8) один раз')
console.log('6. Меняйте категорию и используйте правый клик → "Переместить товар" или авто-перенос')