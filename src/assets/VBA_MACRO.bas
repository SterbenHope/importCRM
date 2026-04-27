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
    categorySheetMap.Add "Стройматериалы", "Стройматериалы"
    categorySheetMap.Add "Электрика и освещение", "Электрика и освещение"
    categorySheetMap.Add "Промышленное оборудование", "Промышленное оборудование"
    categorySheetMap.Add "Автозапчасти и автокомпоненты", "Автозапчасти"
    categorySheetMap.Add "Посуда и кухонная утварь", "Посуда и кухня"
    categorySheetMap.Add "Одежда, головные уборы, аксессуары", "Одежда и аксессуары"
    categorySheetMap.Add "Текстиль и ткани", "Текстиль и ткани"
    categorySheetMap.Add "Упаковочные материалы и складское оборудование", "Упаковка и склад"
    categorySheetMap.Add "Детские товары и игрушки", "Детские товары"
    categorySheetMap.Add "Спортивные товары", "Спортивные товары"
    categorySheetMap.Add "Электроника и гаджеты", "Электроника и гаджеты"
    categorySheetMap.Add "Канцелярские товары", "Канцелярия"
    categorySheetMap.Add "Бытовая техника", "Бытовая техника"
    categorySheetMap.Add "Инструменты", "Инструменты"
    categorySheetMap.Add "Благоустройство и ландшафтный дизайн", "Благоустройство"
    categorySheetMap.Add "Парфюмерия и косметика", "Парфюмерия и косметика"
    categorySheetMap.Add "Хозяйственные товары", "Хозтовары"
    categorySheetMap.Add "Металлоконструкции", "Металлоконструкции"
    categorySheetMap.Add "Мебель и мебельная фурнитура", "Мебель"
    categorySheetMap.Add "Зоотовары и товары для животных", "Зоотовары"
    categorySheetMap.Add "Сценическое оборудование и музыкальные инструменты", "Сцена и музыка"
    categorySheetMap.Add "Товары для интерьера и дизайна помещений", "Интерьер и дизайн"
    categorySheetMap.Add "Прочее", "Прочее"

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
    oldEvents = Application.EnableEvents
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