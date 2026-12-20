import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export async function createAchAuthorizationPdf(params: {
  legalName: string;
  bankName: string;
  accountType: string;
  routingNumber: string;
  accountNumber: string;
  zelleContact: string;
  signatureName: string;
  authorizationText: string;
  submittedAt: Date;
}) {
  const document = await PDFDocument.create();
  const page = document.addPage([612, 792]);
  const regular = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  let y = 730;

  page.drawText('WEZEN STAFFING', { x: 54, y, size: 20, font: bold, color: rgb(0.05, 0.1, 0.18) });
  y -= 42;
  page.drawText('ACH and Zelle Payment Authorization', { x: 54, y, size: 16, font: bold, color: rgb(0.03, 0.57, 0.68) });
  y -= 36;
  page.drawText('Secure payroll enrollment record', { x: 54, y, size: 10, font: regular, color: rgb(0.39, 0.45, 0.55) });
  y -= 42;

  const rows = [
    ['Account holder legal name', params.legalName],
    ['Bank name', params.bankName],
    ['Account type', params.accountType],
    ['Routing number', params.routingNumber],
    ['Account number', params.accountNumber],
    ['Zelle mobile or email', params.zelleContact || 'Not provided'],
    ['Electronic signature', params.signatureName],
    ['Submitted at', params.submittedAt.toISOString()],
  ];

  for (const [label, value] of rows) {
    page.drawText(label, { x: 54, y, size: 9, font: bold, color: rgb(0.39, 0.45, 0.55) });
    page.drawText(value, { x: 230, y, size: 11, font: regular, color: rgb(0.05, 0.1, 0.18) });
    y -= 28;
  }

  y -= 16;
  page.drawText('Authorization', { x: 54, y, size: 12, font: bold, color: rgb(0.05, 0.1, 0.18) });
  y -= 24;
  const words = params.authorizationText.split(/\s+/);
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (regular.widthOfTextAtSize(candidate, 10) > 500) {
      page.drawText(line, { x: 54, y, size: 10, font: regular, color: rgb(0.15, 0.18, 0.23) });
      y -= 16;
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) page.drawText(line, { x: 54, y, size: 10, font: regular, color: rgb(0.15, 0.18, 0.23) });

  return Buffer.from(await document.save());
}
