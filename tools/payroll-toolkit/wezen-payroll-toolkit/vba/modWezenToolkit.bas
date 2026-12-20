Attribute VB_Name = "modWezenToolkit"
Option Explicit

Private Const DASHBOARD_SHEET As String = "Dashboard"
Private Const SETTINGS_SHEET As String = "Settings"
Private Const EMPLOYEES_SHEET As String = "Employees"
Private Const TEMPLATE_SHEET As String = "PAYSTUB"
Private Const HOURS_SHEET As String = "Hours"

Public Sub BuildToolkit()
    Dim ws As Worksheet
    Set ws = ThisWorkbook.Worksheets(DASHBOARD_SHEET)

    DeleteToolkitButtons ws
    AddButton ws, "btnBrowse", "Browse Payroll Folder", ws.Range("D3"), "BrowsePayrollFolder"
    AddButton ws, "btnLoad", "Load Employees", ws.Range("D5"), "LoadEmployees"
    AddButton ws, "btnGenerate", "Generate Paystubs", ws.Range("D7"), "GeneratePaystubs"
    AddButton ws, "btnPDF", "Export PDFs", ws.Range("D9"), "ExportPaystubsToPDF"

    ws.Range("B8").Value = "Toolkit ready"
    MsgBox "Wezen Payroll Toolkit is ready.", vbInformation
End Sub

Private Sub DeleteToolkitButtons(ByVal ws As Worksheet)
    Dim i As Long
    For i = ws.Shapes.Count To 1 Step -1
        If Left$(ws.Shapes(i).Name, 3) = "btn" Then ws.Shapes(i).Delete
    Next i
End Sub

Private Sub AddButton(ByVal ws As Worksheet, ByVal shapeName As String, ByVal caption As String, ByVal anchor As Range, ByVal macroName As String)
    Dim shp As Shape
    Set shp = ws.Shapes.AddShape(5, anchor.Left, anchor.Top, 180, 30)
    shp.Name = shapeName
    shp.TextFrame.Characters.Text = caption
    shp.OnAction = macroName
    shp.Fill.ForeColor.RGB = RGB(18, 58, 90)
    shp.Line.ForeColor.RGB = RGB(18, 58, 90)
    shp.TextFrame.Characters.Font.Color = RGB(255, 255, 255)
    shp.TextFrame.Characters.Font.Bold = True
End Sub

Public Sub BrowsePayrollFolder()
    Dim folderPath As String
    folderPath = PickFolder()
    If Len(folderPath) = 0 Then Exit Sub

    With ThisWorkbook.Worksheets(DASHBOARD_SHEET)
        .Range("B3").Value = folderPath
        If Len(.Range("B6").Value) = 0 Then .Range("B6").Value = folderPath & Application.PathSeparator & "Output"
        .Range("B8").Value = "Payroll folder selected"
    End With
End Sub

Private Function PickFolder() As String
    On Error GoTo fallback
    Dim fd As Object
    Set fd = Application.FileDialog(4)
    With fd
        .Title = "Select payroll folder"
        .AllowMultiSelect = False
        If .Show = -1 Then PickFolder = .SelectedItems(1)
    End With
    Exit Function
fallback:
    PickFolder = InputBox("Enter the full payroll folder path:")
End Function

Public Sub LoadEmployees()
    Dim folderPath As String, fileName As String
    Dim srcWb As Workbook, srcWs As Worksheet
    Dim dict As Object, lastRow As Long, r As Long, employeeName As String
    Dim outWs As Worksheet, keys As Variant, i As Long

    folderPath = Trim$(ThisWorkbook.Worksheets(DASHBOARD_SHEET).Range("B3").Value)
    If Len(folderPath) = 0 Then
        MsgBox "Select the payroll folder first.", vbExclamation
        Exit Sub
    End If

    Application.ScreenUpdating = False
    Application.DisplayAlerts = False
    Set dict = CreateObject("Scripting.Dictionary")
    dict.CompareMode = 1

    fileName = Dir(folderPath & Application.PathSeparator & "*.xls*")
    Do While Len(fileName) > 0
        If Left$(fileName, 2) <> "~$" Then
            Set srcWb = Nothing
            On Error Resume Next
            Set srcWb = Workbooks.Open(folderPath & Application.PathSeparator & fileName, ReadOnly:=True, UpdateLinks:=False)
            On Error GoTo 0
            If Not srcWb Is Nothing Then
                Set srcWs = Nothing
                On Error Resume Next
                Set srcWs = srcWb.Worksheets(HOURS_SHEET)
                On Error GoTo 0
                If Not srcWs Is Nothing Then
                    lastRow = srcWs.Cells(srcWs.Rows.Count, "A").End(xlUp).Row
                    For r = 13 To lastRow
                        employeeName = Trim$(CStr(srcWs.Cells(r, "A").Value))
                        If Len(employeeName) > 0 Then
                            If UCase$(employeeName) <> "NAME" And Val(srcWs.Cells(r, "N").Value) <> 0 Then
                                If Not dict.Exists(employeeName) Then dict.Add employeeName, employeeName
                            End If
                        End If
                    Next r
                End If
                srcWb.Close SaveChanges:=False
            End If
        End If
        fileName = Dir()
    Loop

    Set outWs = ThisWorkbook.Worksheets(EMPLOYEES_SHEET)
    outWs.Range("A2:A10000").ClearContents

    If dict.Count = 0 Then
        Application.ScreenUpdating = True
        MsgBox "No employees were found.", vbExclamation
        Exit Sub
    End If

    keys = dict.Keys
    SortTextArray keys
    For i = LBound(keys) To UBound(keys)
        outWs.Cells(i + 2, "A").Value = keys(i)
    Next i

    With ThisWorkbook.Worksheets(DASHBOARD_SHEET).Range("B4")
        .Validation.Delete
        .Validation.Add Type:=3, AlertStyle:=1, Operator:=1, Formula1:="='" & EMPLOYEES_SHEET & "'!$A$2:$A$" & dict.Count + 1
        .Validation.IgnoreBlank = True
        .Validation.InCellDropdown = True
    End With

    ThisWorkbook.Worksheets(DASHBOARD_SHEET).Range("B8").Value = dict.Count & " employees loaded"
    Application.ScreenUpdating = True
    MsgBox dict.Count & " employees loaded.", vbInformation
End Sub

Private Sub SortTextArray(ByRef arr As Variant)
    Dim i As Long, j As Long, t As Variant
    For i = LBound(arr) To UBound(arr) - 1
        For j = i + 1 To UBound(arr)
            If StrComp(CStr(arr(i)), CStr(arr(j)), vbTextCompare) > 0 Then
                t = arr(i): arr(i) = arr(j): arr(j) = t
            End If
        Next j
    Next i
End Sub

Public Sub GeneratePaystubs()
    Dim employeeName As String, folderPath As String
    Dim records As Collection, rec As Variant, i As Long
    Dim summaryWs As Worksheet

    With ThisWorkbook.Worksheets(DASHBOARD_SHEET)
        folderPath = Trim$(.Range("B3").Value)
        employeeName = Trim$(.Range("B4").Value)
    End With

    If Len(folderPath) = 0 Or Len(employeeName) = 0 Then
        MsgBox "Select a payroll folder and employee first.", vbExclamation
        Exit Sub
    End If

    Application.ScreenUpdating = False
    Application.DisplayAlerts = False

    DeleteOldOutputs
    Set records = CollectPayrollRecords(folderPath, employeeName)

    If records.Count = 0 Then
        Application.ScreenUpdating = True
        MsgBox "No paid payroll rows were found for " & employeeName & ".", vbExclamation
        Exit Sub
    End If

    Set summaryWs = CreateSummarySheet(employeeName)
    For i = 1 To records.Count
        rec = records(i)
        WriteSummaryRow summaryWs, i + 1, rec
        CreatePaystubSheet employeeName, rec, i
    Next i

    summaryWs.Columns("A:O").AutoFit
    ThisWorkbook.Worksheets(DASHBOARD_SHEET).Range("B8").Value = records.Count & " paystubs generated"
    Application.ScreenUpdating = True
    MsgBox records.Count & " paystubs generated for " & employeeName & ".", vbInformation
End Sub

Private Function CollectPayrollRecords(ByVal folderPath As String, ByVal employeeName As String) As Collection
    Dim result As New Collection
    Dim fileName As String, srcWb As Workbook, ws As Worksheet
    Dim lastRow As Long, r As Long, rec As Variant
    Dim regH As Double, otH As Double, dtH As Double, holH As Double
    Dim colK As Double, colN As Double, startDate As Variant, endDate As Variant
    Dim facility As String, rowName As String

    fileName = Dir(folderPath & Application.PathSeparator & "*.xls*")
    Do While Len(fileName) > 0
        If Left$(fileName, 2) <> "~$" Then
            Set srcWb = Nothing
            On Error Resume Next
            Set srcWb = Workbooks.Open(folderPath & Application.PathSeparator & fileName, ReadOnly:=True, UpdateLinks:=False)
            On Error GoTo 0
            If Not srcWb Is Nothing Then
                Set ws = Nothing
                On Error Resume Next
                Set ws = srcWb.Worksheets(HOURS_SHEET)
                On Error GoTo 0
                If Not ws Is Nothing Then
                    regH = 0: otH = 0: dtH = 0: holH = 0: colK = 0: colN = 0: facility = ""
                    startDate = ws.Range("B1").Value
                    endDate = ws.Range("B2").Value
                    lastRow = ws.Cells(ws.Rows.Count, "A").End(xlUp).Row

                    For r = 13 To lastRow
                        rowName = Trim$(CStr(ws.Cells(r, "A").Value))
                        If StrComp(rowName, employeeName, vbTextCompare) = 0 Then
                            ' Wezen rule: blank N means ignore F/G/H/I/K/N for this row.
                            If Len(Trim$(CStr(ws.Cells(r, "N").Value))) > 0 Then
                                regH = regH + NzD(ws.Cells(r, "F").Value)
                                otH = otH + NzD(ws.Cells(r, "G").Value)
                                dtH = dtH + NzD(ws.Cells(r, "H").Value)
                                holH = holH + NzD(ws.Cells(r, "I").Value)
                                colK = colK + NzD(ws.Cells(r, "K").Value)
                                colN = colN + NzD(ws.Cells(r, "N").Value)
                                If Len(facility) = 0 Then facility = CStr(ws.Cells(r, "C").Value)
                            End If
                        End If
                    Next r

                    If colN <> 0 Or colK <> 0 Then
                        rec = Array(CDate(startDate), CDate(endDate), facility, regH, otH, dtH, holH, colK, colN, colK + colN, fileName)
                        result.Add rec
                    End If
                End If
                srcWb.Close SaveChanges:=False
            End If
        End If
        fileName = Dir()
    Loop

    Set CollectPayrollRecords = result
End Function

Private Function NzD(ByVal v As Variant) As Double
    If IsError(v) Or IsEmpty(v) Or Len(Trim$(CStr(v))) = 0 Then
        NzD = 0
    ElseIf IsNumeric(v) Then
        NzD = CDbl(v)
    Else
        NzD = 0
    End If
End Function

Private Sub DeleteOldOutputs()
    Dim ws As Worksheet, names As Collection, n As Variant
    Set names = New Collection
    For Each ws In ThisWorkbook.Worksheets
        If ws.Name = "Summary" Or Left$(ws.Name, 3) = "PP-" Then names.Add ws.Name
    Next ws
    For Each n In names
        ThisWorkbook.Worksheets(CStr(n)).Delete
    Next n
End Sub

Private Function CreateSummarySheet(ByVal employeeName As String) As Worksheet
    Dim ws As Worksheet
    Set ws = ThisWorkbook.Worksheets.Add(After:=ThisWorkbook.Worksheets(ThisWorkbook.Worksheets.Count))
    ws.Name = "Summary"
    ws.Range("A1:O1").Value = Array("Pay Period Start", "Pay Period End", "Pay Date", "Facility", "Regular Hours", "OT Hours", "Double Hours", "Holiday Hours", "Regular Pay", "OT Pay", "Double Pay", "Holiday Pay", "Column K", "Column N", "Total K+N")
    ws.Range("A1:O1").Font.Bold = True
    ws.Range("A1:O1").Interior.Color = RGB(18, 58, 90)
    ws.Range("A1:O1").Font.Color = RGB(255, 255, 255)
    ws.Range("Q1").Value = "Employee"
    ws.Range("R1").Value = employeeName
    Set CreateSummarySheet = ws
End Function

Private Sub WriteSummaryRow(ByVal ws As Worksheet, ByVal rowNum As Long, ByVal rec As Variant)
    ws.Cells(rowNum, "A").Value = rec(0)
    ws.Cells(rowNum, "B").Value = rec(1)
    ws.Cells(rowNum, "C").Value = DateAdd("d", 5, rec(1))
    ws.Cells(rowNum, "D").Value = rec(2)
    ws.Cells(rowNum, "E").Value = rec(3)
    ws.Cells(rowNum, "F").Value = rec(4)
    ws.Cells(rowNum, "G").Value = rec(5)
    ws.Cells(rowNum, "H").Value = rec(6)
    ws.Cells(rowNum, "I").Value = rec(3) * 30
    ws.Cells(rowNum, "J").Value = rec(4) * 45
    ws.Cells(rowNum, "K").Value = rec(5) * 60
    ws.Cells(rowNum, "L").Value = rec(6) * 45
    ws.Cells(rowNum, "M").Value = rec(7)
    ws.Cells(rowNum, "N").Value = rec(8)
    ws.Cells(rowNum, "O").Value = rec(9)
    ws.Range("A" & rowNum & ":C" & rowNum).NumberFormat = "mmmm d, yyyy"
    ws.Range("I" & rowNum & ":O" & rowNum).NumberFormat = "$#,##0.00"
End Sub

Private Sub CreatePaystubSheet(ByVal employeeName As String, ByVal rec As Variant, ByVal index As Long)
    Dim tpl As Worksheet, ws As Worksheet, sheetName As String
    Set tpl = ThisWorkbook.Worksheets(TEMPLATE_SHEET)
    tpl.Copy After:=ThisWorkbook.Worksheets(ThisWorkbook.Worksheets.Count)
    Set ws = ActiveSheet
    sheetName = "PP-" & Format$(rec(1), "yyyy-mm-dd")
    On Error Resume Next
    ws.Name = sheetName
    On Error GoTo 0

    ws.Range("D12").Value = employeeName
    ws.Range("H14").Value = Format$(rec(0), "mmmm d, yyyy") & " to " & Format$(rec(1), "mmmm d, yyyy")
    ws.Range("H16").Value = DateAdd("d", 5, rec(1))
    ws.Range("H16").NumberFormat = "mmmm d, yyyy"

    ws.Range("E23").Value = 30
    ws.Range("F23").Value = rec(3)
    ws.Range("G23").Formula = "=E23*F23"
    ws.Range("E24").Value = 45
    ws.Range("F24").Value = rec(4)
    ws.Range("G24").Formula = "=E24*F24"
    ws.Range("E25").Value = 60
    ws.Range("F25").Value = rec(5)
    ws.Range("G25").Formula = "=E25*F25"
    ws.Range("E26").Value = 45
    ws.Range("F26").Value = rec(6)
    ws.Range("G26").Formula = "=E26*F26"

    ws.Range("G29:G33").Value = 0
    ws.Range("G37").Formula = "=SUM(F23:F26)"
    ws.Range("G38").Formula = "=SUM(G23:G26)"
    ws.Range("G39").Formula = "=SUM(G29:G33)"
    ws.Range("G40").Formula = "=G38-G39"

    ws.PageSetup.PrintArea = "$A$1:$H$40"
    ws.PageSetup.Zoom = False
    ws.PageSetup.FitToPagesWide = 1
    ws.PageSetup.FitToPagesTall = 1
End Sub

Public Sub ExportPaystubsToPDF()
    Dim outputFolder As String, employeeName As String, ws As Worksheet, count As Long
    With ThisWorkbook.Worksheets(DASHBOARD_SHEET)
        outputFolder = Trim$(.Range("B6").Value)
        employeeName = Trim$(.Range("B4").Value)
    End With

    If Len(outputFolder) = 0 Then outputFolder = ThisWorkbook.Path & Application.PathSeparator & "Output"
    EnsureFolder outputFolder
    If Len(employeeName) > 0 Then
        outputFolder = outputFolder & Application.PathSeparator & SafeFileName(employeeName)
        EnsureFolder outputFolder
    End If

    For Each ws In ThisWorkbook.Worksheets
        If Left$(ws.Name, 3) = "PP-" Then
            ws.ExportAsFixedFormat Type:=0, Filename:=outputFolder & Application.PathSeparator & SafeFileName(ws.Name) & ".pdf", Quality:=0, IncludeDocProperties:=True, IgnorePrintAreas:=False, OpenAfterPublish:=False
            count = count + 1
        End If
    Next ws

    MsgBox count & " PDF files exported to:" & vbCrLf & outputFolder, vbInformation
End Sub

Private Sub EnsureFolder(ByVal folderPath As String)
    If Len(Dir(folderPath, vbDirectory)) = 0 Then MkDir folderPath
End Sub

Private Function SafeFileName(ByVal s As String) As String
    Dim bad As Variant, x As Variant
    bad = Array("/", "\", ":", "*", "?", """", "<", ">", "|")
    For Each x In bad
        s = Replace$(s, CStr(x), "-")
    Next x
    SafeFileName = s
End Function
