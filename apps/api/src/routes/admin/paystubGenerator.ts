import express from "express";
import multer from "multer";
import crypto from "crypto";
import { requireAuth, requireRole } from "../../middleware/authMiddleware";
import {
  generatePaystubWorkbook,
  parsePayrollWorkbooks,
  recordsFor,
  summarize,
  ParsedPayroll,
} from "../../services/paystubGenerator";
import { generateUploadedPaystubPdf } from "../../services/uploadedPaystubPdf";
import { sendPaystubEmail } from "../../lib/email";
import {
  downloadSelectedOneDrivePayrollFiles,
  getOneDrivePayrollSnapshot,
  getOneDrivePayrollSyncStatus,
  listOneDrivePayrollFolder,
  queueOneDrivePayrollSync,
} from "../../services/oneDrivePayrollSync";

const router = express.Router();
const UPLOAD_SESSION_TTL_MS = 15 * 60 * 1000;
type UploadSession = { ownerId: string; parsed: ParsedPayroll; annualParsed: ParsedPayroll; expiresAt: number };
const uploadSessions = new Map<string, UploadSession>();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 60, fileSize: 20 * 1024 * 1024, fieldSize: 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    callback(null, /\.xlsx$/i.test(file.originalname));
  },
});

router.use(requireAuth, requireRole("SUPER_ADMIN", "PAYROLL_ADMIN", "HR_ADMIN"));

router.post("/paystub-generator/sync-onedrive", async (_req, res) => {
  try {
    const started = queueOneDrivePayrollSync();
    res.setHeader("Cache-Control", "no-store, private");
    return res.status(202).json({ started, message: started ? "OneDrive payroll synchronization started" : "A OneDrive payroll synchronization is already running" });
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/sync-onedrive failed", error);
    return res.status(500).json({ error: error?.message || "Failed to synchronize OneDrive payroll" });
  }
});

router.get("/paystub-generator/sync-onedrive/status", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  return res.json(getOneDrivePayrollSyncStatus());
});

function uploadedFiles(req: express.Request) {
  return ((req.files as Express.Multer.File[]) || []).map((file) => ({
    originalname: file.originalname,
    buffer: file.buffer,
  }));
}

function removeExpiredSessions() {
  const now = Date.now();
  for (const [id, session] of uploadSessions) {
    if (session.expiresAt <= now) uploadSessions.delete(id);
  }
}

// Do not retain expired payroll rows just because the generator is idle.
// `unref` prevents this housekeeping timer from keeping the API process alive.
const uploadSessionCleanupTimer = setInterval(removeExpiredSessions, 60 * 1000);
uploadSessionCleanupTimer.unref();

function removeOwnerSessions(owner: string) {
  for (const [id, session] of uploadSessions) {
    if (session.ownerId === owner) uploadSessions.delete(id);
  }
}

function ownerId(req: express.Request) {
  return String((req as any).user?.id || "");
}

function annualPayrollWithSelected(parsed: ParsedPayroll, selectedFiles: string[]): ParsedPayroll {
  const snapshot = getOneDrivePayrollSnapshot();
  if (!snapshot) {
    throw Object.assign(new Error("The annual OneDrive payroll index is still loading. Please wait a few minutes and try again."), { status: 503 });
  }
  const replacedFiles = new Set(selectedFiles.map((name) => name.trim().toLocaleLowerCase()));
  const records = snapshot.records
    .filter((record) => !replacedFiles.has(record.sourceFile.trim().toLocaleLowerCase()))
    .concat(parsed.records)
    .sort((a, b) => a.periodEnd.getTime() - b.periodEnd.getTime() || a.sourceFile.localeCompare(b.sourceFile));
  const employees = new Map<string, string>();
  for (const name of [...snapshot.employees, ...parsed.employees]) employees.set(name.trim().toLocaleLowerCase(), name);
  return { records, employees: [...employees.values()].sort(), warnings: [...snapshot.warnings, ...parsed.warnings] };
}

function createUploadSession(req: express.Request, parsed: ParsedPayroll, selectedFiles: string[]) {
  removeExpiredSessions();
  removeOwnerSessions(ownerId(req));
  const sessionId = crypto.randomUUID();
  const expiresAt = Date.now() + UPLOAD_SESSION_TTL_MS;
  uploadSessions.set(sessionId, { ownerId: ownerId(req), parsed, annualParsed: annualPayrollWithSelected(parsed, selectedFiles), expiresAt });
  return { sessionId, expiresAt };
}

async function parsedPayroll(req: express.Request): Promise<{ parsed: ParsedPayroll; annualParsed: ParsedPayroll }> {
  removeExpiredSessions();
  const sessionId = String(req.body.sessionId || "").trim();
  if (sessionId) {
    const session = uploadSessions.get(sessionId);
    if (!session || session.ownerId !== ownerId(req)) {
      throw Object.assign(new Error("Your uploaded payroll session expired. Select the files again."), { status: 410 });
    }
    session.expiresAt = Date.now() + UPLOAD_SESSION_TTL_MS;
    return { parsed: session.parsed, annualParsed: session.annualParsed };
  }
  const files = uploadedFiles(req);
  if (!files.length) throw Object.assign(new Error("Select at least one .xlsx payroll file"), { status: 400 });
  const parsed = await parsePayrollWorkbooks(files);
  return { parsed, annualParsed: annualPayrollWithSelected(parsed, files.map((file) => file.originalname)) };
}

function selection(req: express.Request) {
  const employee = String(req.body.employee || "").trim();
  const year = Number(req.body.year);
  if (!employee || !Number.isInteger(year) || year < 2000 || year > 2100) return null;
  return { employee, year };
}

function candidateDetails(req: express.Request) {
  const addressLine1 = String(req.body.addressLine1 || "").trim();
  const addressLine2 = String(req.body.addressLine2 || "").trim();
  const ssnLast4 = String(req.body.ssnLast4 || "").trim();
  const employeeId = String(req.body.employeeId || "").trim();
  if (!addressLine1 || !addressLine2 || !/^\d{4}$/.test(ssnLast4) || !employeeId) return null;
  return { addressLine1, addressLine2, ssnLast4, employeeId };
}

router.post("/paystub-generator/scan", upload.array("files", 60), async (req, res) => {
  try {
    const files = uploadedFiles(req);
    if (!files.length) return res.status(400).json({ error: "Select at least one .xlsx payroll file" });
    const parsed = await parsePayrollWorkbooks(files);
    const { sessionId, expiresAt } = createUploadSession(req, parsed, files.map((file) => file.originalname));
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({ employees: parsed.employees, warnings: parsed.warnings, sessionId, expiresAt: new Date(expiresAt).toISOString() });
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/scan failed", error);
    return res.status(500).json({ error: error?.message || "Failed to scan payroll files" });
  }
});

router.get("/paystub-generator/onedrive/files", async (req, res) => {
  try {
    const folderId = typeof req.query.folderId === "string" ? req.query.folderId : undefined;
    const listing = await listOneDrivePayrollFolder(folderId);
    res.setHeader("Cache-Control", "no-store, private");
    return res.json(listing);
  } catch (error: any) {
    console.error("GET /api/admin/paystub-generator/onedrive/files failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to list OneDrive payroll files" });
  }
});

router.post("/paystub-generator/onedrive/scan", async (req, res) => {
  try {
    const fileIds = Array.isArray(req.body?.fileIds) ? req.body.fileIds.map(String) : [];
    const files = await downloadSelectedOneDrivePayrollFiles(fileIds);
    const parsed = await parsePayrollWorkbooks(files);
    const { sessionId, expiresAt } = createUploadSession(req, parsed, files.map((file) => file.originalname));
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({
      employees: parsed.employees,
      warnings: parsed.warnings,
      sessionId,
      expiresAt: new Date(expiresAt).toISOString(),
      files: files.map((file) => file.originalname),
    });
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/onedrive/scan failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to process OneDrive payroll files" });
  }
});

router.post("/paystub-generator/preview", upload.array("files", 60), async (req, res) => {
  try {
    const selected = selection(req);
    if (!selected) return res.status(400).json({ error: "Employee and valid payroll year are required" });
    const { parsed, annualParsed } = await parsedPayroll(req);
    const records = recordsFor(parsed, selected.employee, selected.year);
    const annualRecords = recordsFor(annualParsed, selected.employee, selected.year);
    if (!records.length) return res.status(404).json({ error: "No paid rows found for that employee and year" });
    const selectedSummary = summarize(records);
    const latestPeriodEnd = Math.max(...records.map((record) => record.periodEnd.getTime()));
    const ytdPaid = summarize(annualRecords.filter((record) => record.periodEnd.getTime() <= latestPeriodEnd)).totalPaid;
    return res.json({ records, summary: { ...selectedSummary, totalPaid: ytdPaid }, warnings: parsed.warnings });
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/preview failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to preview paystubs" });
  }
});

router.post("/paystub-generator/workbook", upload.array("files", 60), async (req, res) => {
  try {
    const selected = selection(req);
    const candidate = candidateDetails(req);
    if (!selected) return res.status(400).json({ error: "Employee and valid payroll year are required" });
    if (!candidate) return res.status(400).json({ error: "Candidate address, 4-digit SSN ending, and employee ID are required" });
    const { parsed, annualParsed } = await parsedPayroll(req);
    const records = recordsFor(parsed, selected.employee, selected.year);
    const annualRecords = recordsFor(annualParsed, selected.employee, selected.year);
    if (!records.length) return res.status(404).json({ error: "No paid rows found for that employee and year" });
    const output = await generatePaystubWorkbook(selected.employee, selected.year, records, candidate, annualRecords);
    const safeName = selected.employee.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "employee";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}-${selected.year}-paystubs.xlsx"`);
    res.setHeader("Cache-Control", "no-store, private");
    return res.send(output);
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/workbook failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to generate paystub workbook" });
  }
});

router.post("/paystub-generator/pdf", upload.array("files", 60), async (req, res) => {
  try {
    const selected = selection(req);
    const candidate = candidateDetails(req);
    if (!selected) return res.status(400).json({ error: "Employee and valid payroll year are required" });
    if (!candidate) return res.status(400).json({ error: "Candidate address, 4-digit SSN ending, and employee ID are required" });
    const { parsed, annualParsed } = await parsedPayroll(req);
    const records = recordsFor(parsed, selected.employee, selected.year);
    const annualRecords = recordsFor(annualParsed, selected.employee, selected.year);
    if (!records.length) return res.status(404).json({ error: "No paid rows found for that employee and year" });
    const output = await generateUploadedPaystubPdf(selected.employee, candidate, records, undefined, annualRecords);
    const safeName = selected.employee.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "employee";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}-${selected.year}-paystubs.pdf"`);
    res.setHeader("Content-Length", output.length);
    res.setHeader("Cache-Control", "no-store, private");
    return res.send(output);
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/pdf failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to generate paystub PDF" });
  }
});

router.post("/paystub-generator/email", upload.array("files", 60), async (req, res) => {
  try {
    const selected = selection(req);
    const candidate = candidateDetails(req);
    const candidateEmail = String(req.body.candidateEmail || "").trim().toLowerCase();
    if (!selected) return res.status(400).json({ error: "Employee and valid payroll year are required" });
    if (!candidate) return res.status(400).json({ error: "Candidate address, 4-digit SSN ending, and employee ID are required" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail)) return res.status(400).json({ error: "A valid candidate email address is required" });

    const { parsed, annualParsed } = await parsedPayroll(req);
    const records = recordsFor(parsed, selected.employee, selected.year);
    const annualRecords = recordsFor(annualParsed, selected.employee, selected.year);
    if (!records.length) return res.status(404).json({ error: "No paid rows found for that employee and year" });
    const pdf = await generateUploadedPaystubPdf(selected.employee, candidate, records, undefined, annualRecords);
    const safeName = selected.employee.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "employee";
    const fileName = `${safeName}-${selected.year}-paystubs.pdf`;
    await sendPaystubEmail({
      to: candidateEmail,
      employeeName: selected.employee,
      year: selected.year,
      fileName,
      pdf,
    });
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({ ok: true, email: candidateEmail, fileName, payPeriods: records.length });
  } catch (error: any) {
    console.error("POST /api/admin/paystub-generator/email failed", error);
    return res.status(error?.status || 500).json({ error: error?.message || "Failed to email paystub PDF" });
  }
});

export default router;
