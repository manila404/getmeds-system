import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  PageBreak,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from 'docx';

function safeFileBase(receipt) {
  const entity = String(receipt?.entity_key || 'DR').replace(/[^A-Za-z0-9_-]/g, '');
  const num = String(receipt?.dr_number || 'voucher').replace(/[^A-Za-z0-9_-]/g, '');
  return `${entity}-DR-${num}`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Generates a crisp, selectable-text A4 PDF matching the Delivery Receipt
 * voucher layout (11 padded rows per sheet, multi-page support).
 */
export async function downloadDrPdf(drData) {
  const { receipt, entity_profile: profile, pages = [[]], signatory } = drData || {};
  if (!receipt) throw new Error('Missing delivery receipt data.');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 12;
  const contentWidth = pageWidth - margin * 2;

  pages.forEach((rows, pageIdx) => {
    if (pageIdx > 0) doc.addPage();

    let y = margin + 2;

    // Header: Company Info (left) + DR Number Box (right)
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13.5);
    doc.setTextColor(17, 17, 17);
    doc.text(String(profile?.legal_name || receipt.entity_key || ''), margin, y);

    doc.setFontSize(8.5);
    doc.text('DELIVERY RECEIPT', pageWidth - margin, y - 1, { align: 'right' });

    doc.setFont('courier', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(185, 28, 28);
    doc.text(`No. ${receipt.dr_number}`, pageWidth - margin, y + 5.5, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(85, 85, 85);
    doc.text(`Page ${pageIdx + 1} of ${pages.length}`, pageWidth - margin, y + 10, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(68, 68, 68);
    let leftY = y + 4.5;
    const contactLine = [
      profile?.email ? `Email: ${profile.email}` : '',
      profile?.tel ? `Tel No. ${profile.tel}` : '',
    ].filter(Boolean).join('   ');

    const subLines = [
      profile?.address_line_1 || profile?.address || '',
      profile?.address_line_2 || '',
      contactLine,
      profile?.tin || '',
    ].filter(Boolean);

    for (const line of subLines) {
      const wrapped = doc.splitTextToSize(String(line), contentWidth * 0.65);
      doc.text(wrapped, margin, leftY);
      leftY += wrapped.length * 3.8;
    }

    y = Math.max(leftY + 1, y + 13);
    doc.setDrawColor(17, 17, 17);
    doc.setLineWidth(0.6);
    doc.line(margin, y, pageWidth - margin, y);
    y += 4.5;

    // Meta Grid (Left 64% / Right 36%)
    const leftColW = contentWidth * 0.62;
    const rightColX = margin + leftColW + 4;
    const rightColW = contentWidth - leftColW - 4;

    const drawLabeledLine = (x, startY, maxW, label, value) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(17, 17, 17);
      const labelStr = `${label} `;
      const labelW = doc.getTextWidth(labelStr);
      doc.text(labelStr, x, startY);
      doc.setFont('helvetica', 'normal');
      const valLines = doc.splitTextToSize(String(value || '—'), Math.max(20, maxW - labelW));
      doc.text(valLines[0] || '—', x + labelW, startY);
      if (valLines.length > 1) {
        doc.text(valLines.slice(1), x, startY + 4.2);
      }
      return startY + valLines.length * 4.2 + 0.8;
    };

    let ly = y;
    ly = drawLabeledLine(margin, ly, leftColW, 'DELIVERED TO:', receipt.customer_name);
    ly = drawLabeledLine(margin, ly, leftColW, 'ADDRESS:', receipt.delivery_address || '—');
    ly = drawLabeledLine(
      margin,
      ly,
      leftColW,
      'TIN / LTO:',
      `${receipt.tin || '—'}   ·   LTO: ${receipt.lto_license_number || '—'}`
    );

    let ry = y;
    ry = drawLabeledLine(rightColX, ry, rightColW, 'DATE:', receipt.date_issued || '—');
    ry = drawLabeledLine(rightColX, ry, rightColW, 'TERMS:', receipt.terms || '—');
    ry = drawLabeledLine(rightColX, ry, rightColW, 'SI / REF NO.:', receipt.si_number || receipt.external_ref || '—');
    ry = drawLabeledLine(
      rightColX,
      ry,
      rightColW,
      receipt.reference_type === 'transfer_order' ? 'TYPE:' : 'DOCTOR:',
      receipt.reference_type === 'transfer_order' ? 'Warehouse Transfer' : (receipt.doctor_name || 'NNH')
    );

    y = Math.max(ly, ry) + 2;

    // Padded 11-row Items Table
    const padded = [...rows];
    while (padded.length < 11) padded.push(null);

    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      theme: 'grid',
      head: [['ITEM NO.', 'QTY', 'UNIT', 'ARTICLES (Medicine, Batch # & Expiry Date)']],
      body: padded.map((it) =>
        it
          ? [String(it.item_seq_no ?? ''), String(it.quantity ?? ''), String(it.unit || 'pc'), String(it.item_name || '')]
          : [' ', '', '', '']
      ),
      styles: {
        font: 'helvetica',
        fontSize: 9,
        textColor: [17, 17, 17],
        lineColor: [17, 17, 17],
        lineWidth: 0.25,
        cellPadding: { top: 2, right: 2.5, bottom: 2, left: 2.5 },
        minCellHeight: 7,
      },
      headStyles: {
        fillColor: [241, 245, 249],
        textColor: [17, 17, 17],
        fontStyle: 'bold',
        fontSize: 8,
      },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: 18, fontStyle: 'bold' },
        2: { cellWidth: 22 },
        3: { cellWidth: 'auto' },
      },
    });

    const afterTableY = (doc.lastAutoTable?.finalY || y + 85) + 4;

    // Signatory Box
    const sigH = 30;
    const halfW = contentWidth / 2;
    doc.setDrawColor(17, 17, 17);
    doc.setLineWidth(0.4);
    doc.rect(margin, afterTableY, contentWidth, sigH);
    doc.line(margin + halfW, afterTableY, margin + halfW, afterTableY + sigH);
    doc.line(margin, afterTableY + sigH / 2, margin + halfW, afterTableY + sigH / 2);
    doc.line(margin + halfW, afterTableY + sigH - 7, pageWidth - margin, afterTableY + sigH - 7);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(17, 17, 17);
    const issuedLabel = `${signatory?.issued_by_label || 'Issued by:'} `;
    doc.text(issuedLabel, margin + 2.5, afterTableY + 5);
    doc.setFont('helvetica', 'normal');
    doc.text(String(signatory?.issued_by_name || ''), margin + 2.5 + doc.getTextWidth(issuedLabel), afterTableY + 5);

    doc.setFont('helvetica', 'bold');
    doc.text(String(signatory?.delivered_by_label || 'Delivered by:'), margin + 2.5, afterTableY + sigH / 2 + 5);

    doc.setFont('helvetica', 'bolditalic');
    const decl = doc.splitTextToSize(
      String(signatory?.receiver_declaration || 'Received the above goods in good order and condition.'),
      halfW - 5
    );
    doc.text(decl, margin + halfW + 2.5, afterTableY + 5);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(
      String(signatory?.signature_label || "Customer's Signature over Printed Name"),
      margin + halfW + halfW / 2,
      afterTableY + sigH - 2.5,
      { align: 'center' }
    );

    // Disclaimer
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text(
      String(signatory?.disclaimer || '"THIS DOCUMENTS IS NOT VALID FOR CLAIM OF INPUT TAX"'),
      pageWidth / 2,
      afterTableY + sigH + 5.5,
      { align: 'center' }
    );
  });

  doc.save(`${safeFileBase(receipt)}.pdf`);
}

const SOLID_BORDER = { style: BorderStyle.SINGLE, size: 6, color: '111111' };
const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const ALL_BORDERS = { top: SOLID_BORDER, bottom: SOLID_BORDER, left: SOLID_BORDER, right: SOLID_BORDER };
const NO_BORDERS = { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER };

/**
 * Generates an editable Microsoft Word (.docx) Delivery Receipt with real
 * Word tables, bold headers, red DR number, and 11-row sheet pagination.
 */
export async function downloadDrDocx(drData) {
  const { receipt, entity_profile: profile, pages = [[]], signatory } = drData || {};
  if (!receipt) throw new Error('Missing delivery receipt data.');

  const children = [];

  pages.forEach((rows, pageIdx) => {
    if (pageIdx > 0) {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }

    const contactLine = [
      profile?.email ? `Email: ${profile.email}` : '',
      profile?.tel ? `Tel No. ${profile.tel}` : '',
    ].filter(Boolean).join('   ');

    const companyParas = [
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: String(profile?.legal_name || receipt.entity_key || ''), bold: true, size: 28, font: 'Arial' })],
      }),
      ...[profile?.address_line_1 || profile?.address, profile?.address_line_2, contactLine, profile?.tin]
        .filter(Boolean)
        .map(
          (line) =>
            new Paragraph({
              spacing: { after: 20 },
              children: [new TextRun({ text: String(line), size: 17, color: '444444', font: 'Arial' })],
            })
        ),
    ];

    const drBoxParas = [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        spacing: { after: 20 },
        children: [new TextRun({ text: 'DELIVERY RECEIPT', bold: true, size: 18, font: 'Arial' })],
      }),
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        spacing: { after: 20 },
        children: [new TextRun({ text: `No. ${receipt.dr_number}`, bold: true, size: 30, color: 'B91C1C', font: 'Courier New' })],
      }),
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [new TextRun({ text: `Page ${pageIdx + 1} of ${pages.length}`, size: 16, color: '555555', font: 'Arial' })],
      }),
    ];

    // Header table
    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: { top: NO_BORDER, left: NO_BORDER, right: NO_BORDER, insideHorizontal: NO_BORDER, insideVertical: NO_BORDER, bottom: { style: BorderStyle.SINGLE, size: 12, color: '111111' } },
        rows: [
          new TableRow({
            children: [
              new TableCell({ width: { size: 68, type: WidthType.PERCENTAGE }, borders: NO_BORDERS, children: companyParas }),
              new TableCell({ width: { size: 32, type: WidthType.PERCENTAGE }, borders: NO_BORDERS, children: drBoxParas }),
            ],
          }),
        ],
      })
    );

    children.push(new Paragraph({ spacing: { after: 80 } }));

    const metaPara = (label, value) =>
      new Paragraph({
        spacing: { after: 40 },
        children: [
          new TextRun({ text: `${label} `, bold: true, size: 19, font: 'Arial' }),
          new TextRun({ text: String(value || '—'), size: 19, font: 'Arial' }),
        ],
      });

    // Customer + Meta grid
    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: { ...NO_BORDERS, insideHorizontal: NO_BORDER, insideVertical: NO_BORDER },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: 62, type: WidthType.PERCENTAGE },
                borders: NO_BORDERS,
                children: [
                  metaPara('DELIVERED TO:', receipt.customer_name),
                  metaPara('ADDRESS:', receipt.delivery_address || '—'),
                  new Paragraph({
                    spacing: { after: 40 },
                    children: [
                      new TextRun({ text: 'TIN: ', bold: true, size: 19, font: 'Arial' }),
                      new TextRun({ text: `${receipt.tin || '—'}   ·   `, size: 19, font: 'Arial' }),
                      new TextRun({ text: 'LTO: ', bold: true, size: 19, font: 'Arial' }),
                      new TextRun({ text: String(receipt.lto_license_number || '—'), size: 19, font: 'Arial' }),
                    ],
                  }),
                ],
              }),
              new TableCell({
                width: { size: 38, type: WidthType.PERCENTAGE },
                borders: NO_BORDERS,
                children: [
                  metaPara('DATE:', receipt.date_issued || '—'),
                  metaPara('TERMS:', receipt.terms || '—'),
                  metaPara('SI / REF NO.:', receipt.si_number || receipt.external_ref || '—'),
                  metaPara(
                    receipt.reference_type === 'transfer_order' ? 'TYPE:' : 'DOCTOR:',
                    receipt.reference_type === 'transfer_order' ? 'Warehouse Transfer' : (receipt.doctor_name || 'NNH')
                  ),
                ],
              }),
            ],
          }),
        ],
      })
    );

    children.push(new Paragraph({ spacing: { after: 80 } }));

    // Items Table (11 padded rows)
    const padded = [...rows];
    while (padded.length < 11) padded.push(null);

    const cellPad = { top: 70, bottom: 70, left: 100, right: 100 };
    const headCell = (text, widthPct) =>
      new TableCell({
        width: { size: widthPct, type: WidthType.PERCENTAGE },
        borders: ALL_BORDERS,
        margins: cellPad,
        shading: { type: ShadingType.CLEAR, fill: 'F1F5F9', color: 'auto' },
        children: [new Paragraph({ children: [new TextRun({ text, bold: true, size: 17, font: 'Arial' })] })],
      });

    const itemRows = [
      new TableRow({
        tableHeader: true,
        children: [
          headCell('ITEM NO.', 12),
          headCell('QTY', 10),
          headCell('UNIT', 12),
          headCell('ARTICLES (Medicine, Batch # & Expiry Date)', 66),
        ],
      }),
      ...padded.map(
        (it) =>
          new TableRow({
            children: [
              new TableCell({
                borders: ALL_BORDERS,
                margins: cellPad,
                children: [new Paragraph({ children: [new TextRun({ text: it ? String(it.item_seq_no ?? '') : ' ', size: 19, font: 'Arial' })] })],
              }),
              new TableCell({
                borders: ALL_BORDERS,
                margins: cellPad,
                children: [new Paragraph({ children: [new TextRun({ text: it ? String(it.quantity ?? '') : '', bold: true, size: 19, font: 'Arial' })] })],
              }),
              new TableCell({
                borders: ALL_BORDERS,
                margins: cellPad,
                children: [new Paragraph({ children: [new TextRun({ text: it ? String(it.unit || 'pc') : '', size: 19, font: 'Arial' })] })],
              }),
              new TableCell({
                borders: ALL_BORDERS,
                margins: cellPad,
                children: [new Paragraph({ children: [new TextRun({ text: it ? String(it.item_name || '') : '', size: 19, font: 'Arial' })] })],
              }),
            ],
          })
      ),
    ];

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: itemRows,
      })
    );

    children.push(new Paragraph({ spacing: { after: 100 } }));

    // Signatory Grid
    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: 50, type: WidthType.PERCENTAGE },
                borders: ALL_BORDERS,
                margins: { top: 90, bottom: 260, left: 120, right: 120 },
                children: [
                  new Paragraph({
                    children: [
                      new TextRun({ text: `${signatory?.issued_by_label || 'Issued by:'} `, bold: true, size: 18, font: 'Arial' }),
                      new TextRun({ text: String(signatory?.issued_by_name || ''), size: 18, font: 'Arial' }),
                    ],
                  }),
                ],
              }),
              new TableCell({
                width: { size: 50, type: WidthType.PERCENTAGE },
                rowSpan: 2,
                borders: ALL_BORDERS,
                verticalAlign: VerticalAlign.BOTTOM,
                margins: { top: 90, bottom: 90, left: 120, right: 120 },
                children: [
                  new Paragraph({
                    spacing: { after: 360 },
                    children: [
                      new TextRun({
                        text: String(signatory?.receiver_declaration || 'Received the above goods in good order and condition.'),
                        bold: true,
                        italics: true,
                        size: 18,
                        font: 'Arial',
                      }),
                    ],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    border: { top: SOLID_BORDER },
                    spacing: { before: 80 },
                    children: [
                      new TextRun({
                        text: String(signatory?.signature_label || "Customer's Signature over Printed Name"),
                        bold: true,
                        size: 17,
                        font: 'Arial',
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
          new TableRow({
            children: [
              new TableCell({
                width: { size: 50, type: WidthType.PERCENTAGE },
                borders: ALL_BORDERS,
                margins: { top: 90, bottom: 260, left: 120, right: 120 },
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: String(signatory?.delivered_by_label || 'Delivered by:'), bold: true, size: 18, font: 'Arial' })],
                  }),
                ],
              }),
            ],
          }),
        ],
      })
    );

    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 100 },
        children: [
          new TextRun({
            text: String(signatory?.disclaimer || '"THIS DOCUMENTS IS NOT VALID FOR CLAIM OF INPUT TAX"'),
            bold: true,
            size: 17,
            font: 'Arial',
          }),
        ],
      })
    );
  });

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 }, // A4 in twips
            margin: { top: 680, right: 680, bottom: 680, left: 680 },
          },
        },
        children,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  triggerBlobDownload(blob, `${safeFileBase(receipt)}.docx`);
}
