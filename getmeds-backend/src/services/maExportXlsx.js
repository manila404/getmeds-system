'use strict';

/**
 * Marketing Activities export as a formatted Excel file (Dec 22, 2026).
 *
 * One row per target client, grouped under their MKTG, with a TOTAL row per MKTG.
 * MAs without target clients get a single row with all their info (no bare TOTAL).
 * Fund Requested per client = target_amount / 10. Expected ROI = target_amount.
 * ROI % per client = generated / expected × 100. 0.0% when no invoices yet.
 */

const ExcelJS = require('exceljs');

const COLS = [
  { header: 'DATE FILED', width: 14 },
  { header: 'Name of the Requesting Personnel', width: 28 },
  { header: 'Department', width: 18 },
  { header: 'TYPE OF ACTIVITY', width: 22 },
  { header: 'Target Client / Client Group', width: 30 },
  { header: 'Marketing Activity Title', width: 30 },
  { header: 'START DATE', width: 14 },
  { header: 'Total Fund Requested (P)', width: 22 },
  { header: 'Expected Return on Investment (ROI)', width: 28 },
  { header: 'ROI Remarks', width: 26 },
  { header: 'SALES ORDERS/INVOICES', width: 30 },
  { header: 'GENERATED ROI', width: 18 },
  { header: 'ROI %', width: 10 }
];

const MONEY_COLS = [8, 9, 12];
const PCT_COL = 13;

const MONEY = '#,##0.00;[Red]-#,##0.00';
const PCT = '0.0%';
const FILL = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const THIN = { style: 'thin', color: { argb: 'FFD0D0D0' } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const HEADER_FILL = FILL('FF2F5597');
const TOTAL_FILL = FILL('FFD9E2F3');

const fmtDate = (d) => {
  if (!d) return null;
  const s = String(d).slice(0, 10);
  if (s.length < 10) return null;
  const [y, m, day] = s.split('-');
  return `${m}/${day}/${y}`;
};

function addRow(ws, values, opts = {}) {
  const row = ws.addRow(values);
  row.eachCell({ includeEmpty: true }, (cell, n) => {
    cell.border = BORDER;
    cell.alignment = { vertical: 'middle', horizontal: MONEY_COLS.includes(n) ? 'right' : n === PCT_COL ? 'center' : 'left', wrapText: n === 11 };
    if (MONEY_COLS.includes(n)) cell.numFmt = MONEY;
    if (n === PCT_COL) cell.numFmt = PCT;
    if (opts.bold) cell.font = { bold: true };
    if (opts.fill) cell.fill = opts.fill;
  });
  return row;
}

function parseTypes(raw) {
  try { return JSON.parse(raw || '[]').join(', '); } catch { return ''; }
}

/**
 * @param {{ ma, clients: [{ name, target_amount, docs, achieved }] }[]} groups
 */
async function buildMarketingExportWorkbook(groups) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'GetMeds';
  wb.created = new Date();

  const ws = wb.addWorksheet('Marketing Activities', {
    views: [{ state: 'frozen', ySplit: 1 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });
  ws.columns = COLS.map((c) => ({ width: c.width }));

  const hdr = ws.addRow(COLS.map((c) => c.header));
  hdr.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HEADER_FILL;
    cell.border = BORDER;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  hdr.height = 30;

  for (const { ma, clients } of groups) {
    const activityTypes = parseTypes(ma.activity_types);
    const dateFiled = fmtDate(ma.created_at);
    const startDate = fmtDate(ma.start_date);
    const totalRequested = Number(ma.total_requested) || 0;
    const expectedTotal = totalRequested * 10;
    const remarks = ma.roi_remarks || '';
    const dept = ma.department || '';

    if (!clients.length) {
      // No target clients — single row with all MA info
      addRow(ws, [
        dateFiled, ma.requester_name || '', dept, activityTypes, null,
        ma.title || '', startDate,
        totalRequested || null, expectedTotal || null,
        remarks, null, null, null
      ]);
      continue;
    }

    let maGeneratedTotal = 0;
    let maExpectedTotal = 0;
    let isFirst = true;

    for (const cl of clients) {
      const expected = Number(cl.target_amount) || 0;
      const fund = expected / 10;
      const achieved = Number(cl.achieved) || 0;
      const docList = (cl.docs || []).map((d) => d.number || d.reference || '').filter(Boolean).join(', ');
      const hasDocs = achieved > 0 || docList;

      maGeneratedTotal += achieved;
      maExpectedTotal += expected;

      addRow(ws, [
        isFirst ? dateFiled : null,
        isFirst ? (ma.requester_name || '') : null,
        isFirst ? dept : null,
        isFirst ? activityTypes : null,
        cl.name || '',
        isFirst ? (ma.title || '') : null,
        isFirst ? startDate : null,
        fund || null,
        expected || null,
        isFirst ? remarks : null,
        hasDocs ? docList : null,
        hasDocs ? achieved : null,
        expected ? (hasDocs ? achieved / expected : 0) : null
      ]);
      isFirst = false;
    }

    addRow(ws, [
      null, null, null, null, 'TOTAL', null, null,
      totalRequested || null,
      maExpectedTotal || null,
      null, null,
      maGeneratedTotal || null,
      maExpectedTotal ? maGeneratedTotal / maExpectedTotal : null
    ], { bold: true, fill: TOTAL_FILL });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { buildMarketingExportWorkbook };
