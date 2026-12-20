# Wezen Payroll Toolkit v1

This repo contains the first working Excel/VBA version of the Wezen paystub automation.

## What it does

- Selects a OneDrive payroll folder.
- Scans every Excel file in that folder.
- Reads the `Hours` sheet.
- Loads employee names into a dropdown.
- Generates a Summary sheet and one paystub tab per paid week.
- Exports every generated paystub tab as an individual PDF.

## Built-in payroll mapping

- Employee: Column A
- Facility: Column C
- Regular: Column F
- Overtime: Column G
- Double Time: Column H
- Holiday: Column I
- Previous/partial payment: Column K
- Current/additional payment: Column N

## Wezen payment rule

- If Column N is blank, the row is ignored completely, including F/G/H/I.
- If Column N is populated, the row is included.
- For correction rows, total paid is Column K + Column N.

## Install in Excel for Mac

1. Copy `templates/Wezen_Payroll_Toolkit_Starter.xlsx` somewhere outside the repo and open it in Excel.
2. Save As `Wezen_Payroll_Toolkit.xlsm`.
3. Open **Tools > Macro > Visual Basic Editor**.
4. In the VBA editor choose **File > Import File**.
5. Import `vba/modWezenToolkit.bas`.
6. Run `Debug > Compile VBAProject`.
7. Return to Excel and run macro `BuildToolkit` once.
8. Use the buttons on the Dashboard.

## Test

Use `tests/fixtures/151 - 6.29.2026 to 7.5.2026 - Copy.xlsx` in a test payroll folder.

## Important

The starter workbook keeps the uploaded `PAYSTUB` template. Employee-specific address, SSN, and employee ID are still inherited from that template in v1. The next patch will add an Employee Directory sheet so those fields can be generated correctly for every employee.
