import ExcelJS from 'exceljs';

export type WorkbookAvailabilityRow = {
  sheetName: string;
  facilityHint: string;
  candidateName: string;
  clinicianRole: string | null;
  shiftType: 'AM' | 'PM' | 'NOC';
  shiftTimeLabel: string | null;
  date: Date;
  status: string;
  rawValue: string | null;
  fillColor: string | null;
  note: string | null;
  sourceCell: string;
  sourceRow: number;
  sourceColumn: number;
};

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9,
  october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function textOf(value: ExcelJS.CellValue): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('result' in value && value.result != null) return String(value.result);
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join('');
    }
  }
  return String(value).trim();
}

function colorOf(cell: ExcelJS.Cell): string | null {
  const fill = cell.fill;
  if (!fill || fill.type !== 'pattern') return null;
  const color = fill.fgColor;
  if (!color) return null;
  if (color.argb) return color.argb.toUpperCase();
  const indexed = (color as { indexed?: number }).indexed;
  if (indexed != null) return `INDEXED:${indexed}`;
  if (color.theme != null) return `THEME:${color.theme}`;
  return null;
}

function noteOf(cell: ExcelJS.Cell): string | null {
  const note = cell.note;
  if (!note) return null;
  if (typeof note === 'string') return note.trim() || null;
  if ('texts' in note && Array.isArray(note.texts)) {
    return note.texts.map((part) => part.text).join('').trim() || null;
  }
  return null;
}

function classifyColor(color: string | null) {
  if (!color || !/^[A-F0-9]{8}$/.test(color)) return null;
  const red = Number.parseInt(color.slice(2, 4), 16);
  const green = Number.parseInt(color.slice(4, 6), 16);
  const blue = Number.parseInt(color.slice(6, 8), 16);
  if (green > red * 1.08 && green > blue * 1.08) return 'GREEN';
  if (red > green * 1.2 && red > blue * 1.2) return 'RED';
  if (red > 150 && green > 120 && blue < Math.min(red, green) * 0.8) return 'YELLOW';
  return null;
}

function sheetMonthYear(sheet: ExcelJS.Worksheet) {
  const searchable = [sheet.name];
  for (let row = 1; row <= Math.min(3, sheet.rowCount); row += 1) {
    searchable.push(textOf(sheet.getCell(row, 1).value));
  }
  const combined = searchable.join(' ').toLowerCase();
  const monthKey = Object.keys(MONTHS).find((key) => new RegExp(`\\b${key}\\b`, 'i').test(combined));
  const yearMatch = combined.match(/\b(20\d{2})\b/);
  return {
    month: monthKey ? MONTHS[monthKey] : null,
    year: yearMatch ? Number(yearMatch[1]) : new Date().getFullYear(),
  };
}

function dateForColumn(sheet: ExcelJS.Worksheet, column: number, month: number | null, year: number) {
  for (let row = 1; row <= 3; row += 1) {
    const value = sheet.getCell(row, column).value;
    if (value instanceof Date) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
    const numeric = typeof value === 'number' ? value : Number(textOf(value));
    if (month != null && Number.isInteger(numeric) && numeric >= 1 && numeric <= 31) {
      return new Date(Date.UTC(year, month, numeric));
    }
  }
  return null;
}

function shiftHeader(value: string) {
  const match = value.match(/^\s*(AM|PM|NOC)\b\s*(?:\(([^)]+)\))?/i);
  if (!match) return null;
  return { shiftType: match[1].toUpperCase() as 'AM' | 'PM' | 'NOC', timeLabel: match[2]?.trim() || null };
}

function availabilityStatus(rawValue: string, cellColor: string | null, rowColor: string | null) {
  const normalized = rawValue.trim().toLowerCase();
  const rowKind = classifyColor(rowColor);
  const cellKind = classifyColor(cellColor);
  if (rowKind === 'YELLOW') return 'UNRESPONSIVE';
  if (cellKind === 'RED') return 'REPLACEMENT_REQUIRED';
  if (normalized === '1') return 'SCHEDULED';
  if (normalized === 'n/a' || normalized === 'na' || normalized === 'no') return 'UNAVAILABLE';
  if (/\bor\s+(am|pm|noc)\b/i.test(normalized)) return 'ALTERNATE_SHIFT';
  if (cellKind === 'GREEN') return 'AVAILABLE';
  if (!normalized) return 'UNKNOWN';
  return 'NEEDS_REVIEW';
}

export async function parseScheduleWorkbook(buffer: Buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const rows: WorkbookAvailabilityRow[] = [];
  const warnings: string[] = [];
  const parsedSheets: string[] = [];

  for (const sheet of workbook.worksheets) {
    if (!/\b(AM|PM|NOC)\b/i.test(sheet.getColumn(1).values.map((value) => textOf(value as ExcelJS.CellValue)).join(' '))) continue;
    const { month, year } = sheetMonthYear(sheet);
    if (month == null) {
      warnings.push(`${sheet.name}: month could not be determined; sheet skipped.`);
      continue;
    }
    const facilityHint = sheet.name.replace(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/ig, '').trim();
    const dateColumns = new Map<number, Date>();
    for (let column = 2; column <= sheet.columnCount; column += 1) {
      const date = dateForColumn(sheet, column, month, year);
      if (date && date.getUTCMonth() === month) dateColumns.set(column, date);
    }
    if (!dateColumns.size) {
      warnings.push(`${sheet.name}: no calendar columns were found; sheet skipped.`);
      continue;
    }

    let currentShift: ReturnType<typeof shiftHeader> = null;
    parsedSheets.push(sheet.name);
    for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const nameCell = sheet.getCell(rowNumber, 1);
      const firstColumnText = textOf(nameCell.value).trim();
      const header = shiftHeader(firstColumnText);
      if (header) {
        currentShift = header;
        continue;
      }
      if (!currentShift || !firstColumnText || /^(name|employee|candidate)$/i.test(firstColumnText)) continue;
      const rowColor = colorOf(nameCell);
      for (const [column, date] of dateColumns) {
        const cell = sheet.getCell(rowNumber, column);
        const rawValue = textOf(cell.value).trim();
        rows.push({
          sheetName: sheet.name,
          facilityHint,
          candidateName: firstColumnText,
          clinicianRole: null,
          shiftType: currentShift.shiftType,
          shiftTimeLabel: currentShift.timeLabel,
          date,
          status: availabilityStatus(rawValue, colorOf(cell), rowColor),
          rawValue: rawValue || null,
          fillColor: colorOf(cell),
          note: noteOf(cell) || noteOf(nameCell),
          sourceCell: cell.address,
          sourceRow: rowNumber,
          sourceColumn: column,
        });
      }
    }
  }

  return { rows, warnings, sheetNames: parsedSheets };
}

// Keep workbook parsing behind an async boundary for callers. The previous
// worker-thread wrapper was removed with the scheduling experiment, but this
// compatibility export prevents the remaining refresh endpoint from blocking
// production builds.
export async function parseScheduleWorkbookOffThread(buffer: Buffer) {
  return parseScheduleWorkbook(buffer);
}
