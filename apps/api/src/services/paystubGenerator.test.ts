import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import { generatePaystubWorkbook, parsePayrollWorkbooks, recordsFor, recordsWithYtdPaid, summarize } from "./paystubGenerator";
import { generateUploadedPaystubPdf } from "./uploadedPaystubPdf";

async function sourceWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Hours");
  sheet.getCell("B1").value = new Date("2026-08-03T00:00:00Z");
  sheet.getCell("B2").value = new Date("2026-08-09T00:00:00Z");
  sheet.getCell("A13").value = "Test Employee";
  sheet.getCell("C13").value = "Facility A";
  sheet.getCell("F13").value = 8;
  sheet.getCell("N13").value = null;
  sheet.getCell("A14").value = "Test Employee";
  sheet.getCell("C14").value = "Facility A";
  sheet.getCell("D14").value = 30;
  sheet.getCell("F14").value = 10;
  sheet.getCell("G14").value = 2;
  sheet.getCell("K14").value = 100;
  sheet.getCell("N14").value = 300;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

test("ignores rows with blank N and totals K + N", async () => {
  const parsed = await parsePayrollWorkbooks([{ originalname: "week.xlsx", buffer: await sourceWorkbook() }]);
  const records = recordsFor(parsed, "Test Employee", 2026);
  assert.equal(records.length, 1);
  assert.equal(records[0].regularHours, 10);
  assert.equal(records[0].overtimeHours, 2);
  assert.equal(records[0].calculatedEarnings, 390);
  assert.equal(records[0].totalPaid, 400);
  assert.equal(records[0].periodStart.toISOString().slice(0, 10), "2026-08-03");
  assert.equal(records[0].periodEnd.toISOString().slice(0, 10), "2026-08-09");
  assert.equal(records[0].payDate.toISOString().slice(0, 10), "2026-08-14");
  assert.equal(summarize(records).totalPaid, 400);
  assert.equal(recordsWithYtdPaid(records)[0].ytdPaid, 400);
});

test("uses each paid row's Column D rate for calculated earnings", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Hours");
  sheet.getCell("B1").value = new Date("2026-10-19T00:00:00Z");
  sheet.getCell("B2").value = new Date("2026-10-25T00:00:00Z");
  sheet.getCell("A44").value = "LVN Employee";
  sheet.getCell("B44").value = "LVN";
  sheet.getCell("C44").value = "Skyline Healthcare Center";
  sheet.getCell("D44").value = 48;
  sheet.getCell("F44").value = 46.51666666666666;
  sheet.getCell("G44").value = 10.950000000000003;
  sheet.getCell("H44").value = 3.0166666666666693;
  sheet.getCell("N44").value = 3310.8;
  const parsed = await parsePayrollWorkbooks([{ originalname: "167.xlsx", buffer: Buffer.from(await workbook.xlsx.writeBuffer()) }]);
  const [record] = recordsFor(parsed, "LVN Employee", 2026);
  assert.equal(record.regularRate, 48);
  assert.equal(record.overtimeRate, 72);
  assert.equal(record.doubleTimeRate, 96);
  assert.equal(record.calculatedEarnings, 3310.8);
  assert.equal(record.totalPaid, 3310.8);
});

test("YTD Paid includes earlier annual records that are not selected for output", async () => {
  const parsed = await parsePayrollWorkbooks([{ originalname: "selected-week.xlsx", buffer: await sourceWorkbook() }]);
  const selected = recordsFor(parsed, "Test Employee", 2026);
  const earlier = {
    ...selected[0],
    sourceFile: "january-week.xlsx",
    periodStart: new Date("2026-01-05T00:00:00Z"),
    periodEnd: new Date("2026-01-11T00:00:00Z"),
    payDate: new Date("2026-01-16T00:00:00Z"),
    previousPayment: 0,
    actualPayment: 250,
    totalPaid: 250,
  };
  assert.equal(recordsWithYtdPaid(selected, [earlier, ...selected])[0].ytdPaid, 650);
});

test("parses the representative payroll fixture and creates the template-based output", async () => {
  const fixture = path.resolve(process.cwd(), "../../tools/payroll-toolkit/wezen-payroll-toolkit/tests/fixtures/151 - 6.29.2026 to 7.5.2026   - Copy.xlsx");
  const fixtureExists = fs.existsSync(fixture);
  const parsed = await parsePayrollWorkbooks([{
    originalname: fixtureExists ? path.basename(fixture) : "synthetic-payroll.xlsx",
    buffer: fixtureExists ? fs.readFileSync(fixture) : await sourceWorkbook(),
  }]);
  assert.ok(parsed.employees.length > 0);
  const employee = parsed.employees[0];
  const records = recordsFor(parsed, employee, 2026);
  assert.ok(records.length > 0);
  const output = await generatePaystubWorkbook(employee, 2026, records, {
    addressLine1: "123 Main Street",
    addressLine2: "Oakland, CA 94601",
    ssnLast4: "4321",
    employeeId: "WS1001",
  });
  const generated = new ExcelJS.Workbook();
  await generated.xlsx.load(output as any);
  assert.ok(generated.getWorksheet("Summary"));
  assert.equal(generated.getWorksheet("PAYSTUB"), undefined);
  const paystub = generated.worksheets.find((sheet) => sheet.name.startsWith("PP-"));
  assert.ok(paystub);
  assert.equal(paystub.getCell("D14").value, "123 Main Street");
  assert.equal(paystub.getCell("D15").value, "Oakland, CA 94601");
  assert.equal(paystub.getCell("D17").value, "XXX-XX-4321");
  assert.equal(paystub.getCell("D19").value, "WS1001");
  assert.equal(paystub.getCell("C41").value, "YTD PAID");
  assert.equal(paystub.getCell("G41").value, recordsWithYtdPaid(records)[0].ytdPaid);

  const pdf = await generateUploadedPaystubPdf(employee, {
    addressLine1: "123 Main Street",
    addressLine2: "Oakland, CA 94601",
    ssnLast4: "4321",
    employeeId: "WS1001",
  }, records);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(pdf.includes(Buffer.from("K + N")), false);
});
