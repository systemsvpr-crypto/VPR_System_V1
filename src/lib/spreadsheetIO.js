import * as XLSX from 'xlsx';
import Papa from 'papaparse';

// One place for every "Export / Download Template / Import" in the app, so each
// of them offers both CSV and Excel (.xlsx) and they all behave the same way.

export const FORMAT_CSV = 'csv';
export const FORMAT_XLSX = 'xlsx';

// File-picker filter for every spreadsheet import.
export const SPREADSHEET_ACCEPT = '.csv,.xlsx,.xls';

export const isSpreadsheetFile = (file) => /\.(csv|xlsx|xls)$/i.test(file?.name || '');
const isCsvFile = (file) => /\.csv$/i.test(file?.name || '');

// "orders_export.csv" + xlsx -> "orders_export.xlsx"
export const withExtension = (filename, format) =>
  `${String(filename || 'export').replace(/\.(csv|xlsx|xls)$/i, '')}.${format}`;

export const triggerBlobDownload = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const cellText = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return v;
};

// Accepts rows as arrays (first row = header) or as objects (+ optional
// header order) and returns plain array-of-arrays.
const toAoa = (rows, headers) => {
  if (!rows?.length) return headers?.length ? [headers] : [];
  if (Array.isArray(rows[0])) return rows;
  const keys = headers?.length ? headers : Object.keys(rows[0]);
  return [keys, ...rows.map((r) => keys.map((k) => r[k]))];
};

const autoWidths = (aoa) => {
  const widths = [];
  aoa.forEach((row) =>
    row.forEach((v, i) => {
      const len = String(v ?? '').length;
      widths[i] = Math.max(widths[i] || 0, len);
    }),
  );
  return widths.map((w) => ({ wch: Math.min(Math.max(w + 2, 10), 60) }));
};

const aoaToCsv = (aoa) => '\uFEFF' + Papa.unparse(aoa.map((r) => r.map(cellText)));

/**
 * Download one table as CSV or Excel.
 * @param {Object} o
 * @param {Array<Array>|Array<Object>} o.rows  arrays (first = header) or objects
 * @param {string[]} [o.headers]  column order when rows are objects
 * @param {string} o.filename  extension is replaced to match the format
 * @param {'csv'|'xlsx'} o.format
 * @param {string} [o.sheetName]
 * @param {Array} [o.cols]  explicit xlsx column widths ({wch})
 */
export const downloadTable = ({ rows, headers, filename, format = FORMAT_CSV, sheetName = 'Sheet1', cols }) =>
  downloadSheets({ sheets: [{ name: sheetName, rows, headers, cols }], filename, format });

/**
 * Download several tables. Excel gets one sheet each; CSV (which has no sheets)
 * gets them stacked, each under its sheet name, separated by a blank line.
 */
export const downloadSheets = ({ sheets, filename, format = FORMAT_CSV }) => {
  const list = sheets.map((s) => ({ ...s, aoa: toAoa(s.rows, s.headers) }));

  if (format === FORMAT_XLSX) {
    const wb = XLSX.utils.book_new();
    const used = new Set();
    list.forEach((s, i) => {
      const ws = XLSX.utils.aoa_to_sheet(s.aoa);
      ws['!cols'] = s.cols || autoWidths(s.aoa);
      let name = String(s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `Sheet${i + 1}`;
      while (used.has(name)) name = `${name.slice(0, 28)}_${i + 1}`;
      used.add(name);
      XLSX.utils.book_append_sheet(wb, ws, name);
    });
    XLSX.writeFile(wb, withExtension(filename, FORMAT_XLSX));
    return;
  }

  const aoa =
    list.length === 1
      ? list[0].aoa
      : list.flatMap((s, i) => [...(i ? [[]] : []), [s.name], ...s.aoa]);
  triggerBlobDownload(
    new Blob([aoaToCsv(aoa)], { type: 'text/csv;charset=utf-8;' }),
    withExtension(filename, FORMAT_CSV),
  );
};

/** Download an already-built SheetJS worksheet as Excel (as-is) or CSV. */
export const downloadWorksheet = (ws, filename, format = FORMAT_XLSX, sheetName = 'Sheet1') => {
  if (format === FORMAT_XLSX) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, String(sheetName).slice(0, 31));
    XLSX.writeFile(wb, withExtension(filename, FORMAT_XLSX));
    return;
  }
  const csv = XLSX.utils.sheet_to_csv(ws);
  triggerBlobDownload(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }), withExtension(filename, FORMAT_CSV));
};

// ── ExcelJS workbooks (styled reports) ───────────────────────────────────────

const excelJsCellText = (cell) => {
  if (cell.isMerged && cell.master && cell.master !== cell) return '';
  const v = cell.value;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return v.result ?? '';
    if ('text' in v) return v.text;
    if ('error' in v) return v.error;
  }
  return v;
};

/**
 * Download an ExcelJS workbook as Excel (styled, unchanged) or as CSV (values
 * only; multiple sheets stacked like downloadSheets).
 */
export const downloadExcelJsWorkbook = async (workbook, filename, format = FORMAT_XLSX) => {
  if (format === FORMAT_XLSX) {
    const buffer = await workbook.xlsx.writeBuffer();
    triggerBlobDownload(
      new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      withExtension(filename, FORMAT_XLSX),
    );
    return;
  }
  const sheets = [];
  workbook.eachSheet((ws) => {
    const rows = [];
    const colCount = ws.columnCount;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const out = [];
      for (let c = 1; c <= colCount; c++) out.push(excelJsCellText(row.getCell(c)));
      rows.push(out);
    }
    sheets.push({ name: ws.name, rows });
  });
  downloadSheets({ sheets, filename, format: FORMAT_CSV });
};

// ── Import ───────────────────────────────────────────────────────────────────

const pad = (n) => String(n).padStart(2, '0');

// Excel cell -> the text a user would have typed into a CSV for it, so
// importers written against CSV keep working: dates as YYYY-MM-DD, times as
// HH:MM, numbers unformatted (no thousands separators).
const xlsxCellToText = (cell) => {
  if (!cell) return '';
  if (cell.t === 'n' && cell.z && XLSX.SSF.is_date(cell.z)) {
    const d = XLSX.SSF.parse_date_code(cell.v);
    if (d) {
      const time = `${pad(d.H)}:${pad(d.M)}`;
      if (cell.v < 1) return time; // time-only cell
      const date = `${d.y}-${pad(d.m)}-${pad(d.d)}`;
      return d.H || d.M ? `${date} ${time}` : date;
    }
  }
  if (cell.t === 'n') return String(cell.v);
  if (cell.t === 'b') return cell.v ? 'TRUE' : 'FALSE';
  if (cell.t === 'e') return '';
  return cell.v === undefined || cell.v === null ? '' : String(cell.v);
};

const readAsArrayBuffer = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read file'));
    reader.readAsArrayBuffer(file);
  });

/**
 * Parse an uploaded CSV / XLSX / XLS file into Papa-style results
 * `{ data: Object[], errors: [], meta: { fields } }` (header row -> keys, empty
 * rows skipped, every value a string). CSV goes through Papa exactly as before;
 * Excel's first sheet is converted to the same shape.
 */
export const parseSpreadsheetFile = async (file, { transformHeader } = {}) => {
  const tf = transformHeader || ((h) => h);
  if (isCsvFile(file)) {
    return new Promise((resolve, reject) => {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        transformHeader: tf,
        complete: resolve,
        error: reject,
      });
    });
  }

  const buffer = await readAsArrayBuffer(file);
  // cellNF keeps each cell's number format, needed to tell date/time cells apart.
  const wb = XLSX.read(buffer, { type: 'array', cellNF: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws['!ref']) return { data: [], errors: [], meta: { fields: [] } };

  const range = XLSX.utils.decode_range(ws['!ref']);
  const grid = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      row.push(xlsxCellToText(ws[XLSX.utils.encode_cell({ r, c })]));
    }
    grid.push(row);
  }
  const headerIdx = grid.findIndex((row) => row.some((v) => String(v).trim() !== ''));
  if (headerIdx === -1) return { data: [], errors: [], meta: { fields: [] } };

  const fields = grid[headerIdx].map((h, i) => tf(String(h)) || `Column ${i + 1}`);
  const data = grid
    .slice(headerIdx + 1)
    .filter((row) => row.some((v) => String(v).trim() !== ''))
    .map((row) => Object.fromEntries(fields.map((f, i) => [f, row[i] ?? ''])));
  return { data, errors: [], meta: { fields } };
};
