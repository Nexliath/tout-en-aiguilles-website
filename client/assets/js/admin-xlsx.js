// Export .xlsx des pages admin. Remplace SheetJS (cdn xlsx 0.18.5), dont
// l'édition communautaire n'a pas de correctif pour la pollution de
// prototype et le ReDoS. ExcelJS est chargé en global par la page.
async function downloadXlsx(filename, sheetName, columns, rows) {
  if (typeof ExcelJS === 'undefined') {
    if (typeof Toast !== 'undefined') Toast.show('Export Excel indisponible', 'error');
    return;
  }
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(String(sheetName).slice(0, 31));
  sheet.columns = columns.map(col => ({ header: col.header, key: col.key, width: col.width }));
  for (const row of rows) sheet.addRow(row);
  const buf = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
