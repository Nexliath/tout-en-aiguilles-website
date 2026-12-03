const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { parseFirstSheetRows, SpreadsheetError } = require('../server/utils/spreadsheet');

async function workbookBuffer(rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Produits');
  sheet.addRow(['Nom', 'Prix', 'Stock', 'Catégorie', 'Description', 'Tags', 'Mis en avant']);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

test('parse un classeur produits .xlsx', async () => {
  const buffer = await workbookBuffer([
    ['Bouquet', 24.5, 3, 'Fleurs', 'Fait main', 'fleur, cadeau', 'oui'],
  ]);
  const rows = await parseFirstSheetRows(buffer);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Nom, 'Bouquet');
  assert.equal(rows[0].Prix, '24.5');
  assert.equal(rows[0].Stock, '3');
  assert.equal(rows[0]['Mis en avant'], 'oui');
});

test('rejette le format .xls et un buffer vide', async () => {
  const ole = Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
  await assert.rejects(() => parseFirstSheetRows(ole), SpreadsheetError);
  await assert.rejects(() => parseFirstSheetRows(Buffer.from('pas un excel')), (err) => err.status === 400);
});
