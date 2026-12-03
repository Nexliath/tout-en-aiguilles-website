const ExcelJS = require('exceljs');

// Lecture .xlsx des imports produits. Remplace le paquet `xlsx` (SheetJS),
// qui n'a pas de correctif publié pour la pollution de prototype et le ReDoS.
// Le format binaire .xls (OLE) n'est pas accepté : ExcelJS ne le lit pas.

class SpreadsheetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpreadsheetError';
    this.status = 400;
  }
}

function cellToString(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text.trim();
    if (Object.prototype.hasOwnProperty.call(value, 'result')) return cellToString(value.result);
    if (Array.isArray(value.richText)) {
      return value.richText.map(part => (part && part.text) || '').join('').trim();
    }
  }
  return String(value).trim();
}

function assertXlsxBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new SpreadsheetError('Fichier Excel invalide');
  }
  if (buffer[0] === 0xD0 && buffer[1] === 0xCF && buffer[2] === 0x11 && buffer[3] === 0xE0) {
    throw new SpreadsheetError('Le format .xls n’est plus accepté. Enregistrez le fichier au format .xlsx.');
  }
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4B)) {
    throw new SpreadsheetError('Fichier .xlsx attendu');
  }
}

async function parseFirstSheetRows(buffer) {
  assertXlsxBuffer(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new SpreadsheetError('Lecture du fichier Excel impossible. Vérifiez qu’il s’agit d’un .xlsx valide.');
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];

  const headerRow = sheet.getRow(1);
  const headers = [];
  for (let col = 1; col <= headerRow.cellCount; col++) {
    headers[col] = cellToString(headerRow.getCell(col).value);
  }

  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj = {};
    let any = false;
    for (let col = 1; col < headers.length; col++) {
      const key = headers[col];
      if (!key) continue;
      const value = cellToString(row.getCell(col).value);
      if (value !== '') any = true;
      obj[key] = value;
    }
    if (any) rows.push(obj);
  });
  return rows;
}

module.exports = { parseFirstSheetRows, SpreadsheetError, cellToString, assertXlsxBuffer };
