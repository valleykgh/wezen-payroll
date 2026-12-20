import { getMicrosoftGraphAccessToken as graphToken, isMicrosoftGraphConfigured } from "./microsoftGraphAuth";
import { prisma } from "../prisma";
import { parsePayrollWorkbooks, ParsedPayroll } from "./paystubGenerator";

const GRAPH = "https://graph.microsoft.com/v1.0";

function required(name: string) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

async function graphJson(url: string, token: string) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`Microsoft Graph request failed (${response.status})`);
  return response.json() as Promise<any>;
}

function oneDriveOwner() {
  return encodeURIComponent(required("MS_ONEDRIVE_USER"));
}

function configuredPayrollFolder() {
  return String(process.env.PAYROLL_ONEDRIVE_FOLDER || "Payroll/Payroll Files/2026").replace(/^\/+|\/+$/g, "");
}

function payrollBrowserFolder() {
  const explicitlyConfigured = String(process.env.PAYROLL_ONEDRIVE_BROWSER_FOLDER || "").trim();
  if (explicitlyConfigured) return explicitlyConfigured.replace(/^\/+|\/+$/g, "");
  return configuredPayrollFolder().replace(/\/(?:19|20)\d{2}$/, "");
}

function encodedPath(path: string) {
  return path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

async function driveItem(itemId: string, token: string) {
  return graphJson(`${GRAPH}/users/${oneDriveOwner()}/drive/items/${encodeURIComponent(itemId)}?$select=id,name,size,lastModifiedDateTime,file,folder,parentReference`, token);
}

async function browserRoot(token: string) {
  return graphJson(`${GRAPH}/users/${oneDriveOwner()}/drive/root:/${encodedPath(payrollBrowserFolder())}?$select=id,name,folder,parentReference`, token);
}

async function isWithinBrowserRoot(item: any, rootId: string, token: string) {
  if (String(item.id) === rootId) return true;
  let parentId = String(item.parentReference?.id || "");
  for (let depth = 0; parentId && depth < 20; depth += 1) {
    if (parentId === rootId) return true;
    const parent = await driveItem(parentId, token);
    parentId = String(parent.parentReference?.id || "");
  }
  return false;
}

async function listPayrollFiles(token: string) {
  const owner = oneDriveOwner();
  const folder = encodedPath(configuredPayrollFolder());
  let url = `${GRAPH}/users/${owner}/drive/root:/${folder}:/children?$select=id,name,size,eTag,webUrl,lastModifiedDateTime,file`;
  const files: any[] = [];
  while (url) {
    const page = await graphJson(url, token);
    files.push(...(page.value || []).filter((item: any) => item.file && /\.xlsx$/i.test(item.name)));
    url = page["@odata.nextLink"] || "";
  }
  return files;
}

async function download(itemId: string, token: string) {
  const owner = encodeURIComponent(required("MS_ONEDRIVE_USER"));
  const response = await fetch(`${GRAPH}/users/${owner}/drive/items/${encodeURIComponent(itemId)}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Could not download payroll workbook (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

export type OneDrivePayrollFile = {
  id: string;
  name: string;
  size: number;
  lastModifiedDateTime: string | null;
};

export type OneDrivePayrollFolder = {
  id: string;
  name: string;
};

export async function listOneDrivePayrollFolder(folderId?: string): Promise<{
  current: OneDrivePayrollFolder;
  folders: OneDrivePayrollFolder[];
  files: OneDrivePayrollFile[];
}> {
  const token = await graphToken();
  const root = await browserRoot(token);
  const current = folderId ? await driveItem(folderId, token) : root;
  if (!current.folder || !(await isWithinBrowserRoot(current, String(root.id), token))) {
    throw Object.assign(new Error("That folder is outside the configured payroll area"), { status: 403 });
  }

  let url = `${GRAPH}/users/${oneDriveOwner()}/drive/items/${encodeURIComponent(String(current.id))}/children?$select=id,name,size,lastModifiedDateTime,file,folder`;
  const children: any[] = [];
  while (url) {
    const page = await graphJson(url, token);
    children.push(...(page.value || []));
    url = page["@odata.nextLink"] || "";
  }

  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });
  return {
    current: { id: String(current.id), name: String(current.name) },
    folders: children.filter((item) => item.folder).map((item) => ({ id: String(item.id), name: String(item.name) })).sort(byName),
    files: children
      .filter((item) => item.file && /\.xlsx$/i.test(item.name))
      .map((item) => ({
        id: String(item.id),
        name: String(item.name),
        size: Number(item.size || 0),
        lastModifiedDateTime: item.lastModifiedDateTime ? String(item.lastModifiedDateTime) : null,
      }))
      .sort(byName),
  };
}

export async function listOneDrivePayrollFiles(): Promise<OneDrivePayrollFile[]> {
  const token = await graphToken();
  const files = await listPayrollFiles(token);
  return files
    .map((item: any) => ({
      id: String(item.id),
      name: String(item.name),
      size: Number(item.size || 0),
      lastModifiedDateTime: item.lastModifiedDateTime ? String(item.lastModifiedDateTime) : null,
    }))
    .sort((a: OneDrivePayrollFile, b: OneDrivePayrollFile) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export async function downloadSelectedOneDrivePayrollFiles(itemIds: string[]) {
  const uniqueIds = [...new Set(itemIds.map((id) => String(id).trim()).filter(Boolean))];
  if (!uniqueIds.length) throw Object.assign(new Error("Select at least one OneDrive payroll file"), { status: 400 });
  if (uniqueIds.length > 60) throw Object.assign(new Error("Select no more than 60 payroll files"), { status: 400 });

  const token = await graphToken();
  const root = await browserRoot(token);
  const selected = await Promise.all(uniqueIds.map((id) => driveItem(id, token)));
  for (const item of selected) {
    if (!item.file || !/\.xlsx$/i.test(String(item.name)) || !(await isWithinBrowserRoot(item, String(root.id), token))) {
      throw Object.assign(new Error("One or more selected files are outside the configured payroll area"), { status: 400 });
    }
  }

  return Promise.all(selected.map(async (item: any) => ({
    originalname: String(item.name),
    buffer: await download(String(item.id), token),
  })));
}

export type OneDrivePayrollSyncStatus = {
  state: "idle" | "running" | "completed" | "failed";
  startedAt: string | null;
  completedAt: string | null;
  filesFound: number;
  filesProcessed: number;
  mappedEmployees: number;
  importedPeriods: number;
  currentFile: string | null;
  warnings: string[];
  error: string | null;
};

let syncStatus: OneDrivePayrollSyncStatus = {
  state: "idle", startedAt: null, completedAt: null, filesFound: 0,
  filesProcessed: 0, mappedEmployees: 0, importedPeriods: 0,
  currentFile: null, warnings: [], error: null,
};

let payrollSnapshot: ParsedPayroll | null = null;

export function getOneDrivePayrollSnapshot(): ParsedPayroll | null {
  if (!payrollSnapshot) return null;
  return {
    employees: [...payrollSnapshot.employees],
    records: payrollSnapshot.records.map((record) => ({ ...record })),
    warnings: [...payrollSnapshot.warnings],
  };
}

export function getOneDrivePayrollSyncStatus(): OneDrivePayrollSyncStatus {
  return { ...syncStatus, warnings: [...syncStatus.warnings] };
}

export async function syncOneDrivePayroll() {
  const token = await graphToken();
  const files = await listPayrollFiles(token);
  const employees = await prisma.employee.findMany({
    where: { active: true, payrollSourceName: { not: null } },
    select: { id: true, payrollSourceName: true },
  });
  const mapping = new Map(employees.map((employee) => [employee.payrollSourceName!.trim().toLocaleLowerCase(), employee.id]));
  let importedPeriods = 0;
  const warnings: string[] = [];
  const snapshotRecords: ParsedPayroll["records"] = [];
  const snapshotEmployees = new Map<string, string>();
  syncStatus = { ...syncStatus, filesFound: files.length, mappedEmployees: mapping.size };

  for (const item of files) {
    syncStatus = { ...syncStatus, currentFile: item.name };
    try {
      const buffer = await download(item.id, token);
      const parsed = await parsePayrollWorkbooks([{ originalname: item.name, buffer }]);
      warnings.push(...parsed.warnings);
      snapshotRecords.push(...parsed.records);
      for (const employee of parsed.employees) snapshotEmployees.set(employee.trim().toLocaleLowerCase(), employee);
      const source = await prisma.payrollSourceFile.upsert({
        where: { driveItemId: item.id },
        update: { name: item.name, eTag: item.eTag || null, webUrl: item.webUrl || null, lastModified: item.lastModifiedDateTime ? new Date(item.lastModifiedDateTime) : null, syncedAt: new Date() },
        create: { driveItemId: item.id, name: item.name, eTag: item.eTag || null, webUrl: item.webUrl || null, lastModified: item.lastModifiedDateTime ? new Date(item.lastModifiedDateTime) : null },
      });
      await prisma.importedPaystubPeriod.deleteMany({ where: { sourceFileId: source.id } });
      for (const record of parsed.records) {
        const employeeId = mapping.get(record.employee.trim().toLocaleLowerCase());
        if (!employeeId) continue;
        await prisma.importedPaystubPeriod.create({
          data: {
            employeeId,
            sourceFileId: source.id,
            periodStart: record.periodStart,
            periodEnd: record.periodEnd,
            payDate: record.payDate,
            record: JSON.parse(JSON.stringify(record)),
          },
        });
        importedPeriods += 1;
      }
    } catch (error: any) {
      warnings.push(`${item.name}: ${error?.message || "sync failed"}`);
    } finally {
      syncStatus = {
        ...syncStatus,
        filesProcessed: syncStatus.filesProcessed + 1,
        importedPeriods,
        warnings: [...warnings],
      };
    }
  }
  snapshotRecords.sort((a, b) => a.periodEnd.getTime() - b.periodEnd.getTime() || a.sourceFile.localeCompare(b.sourceFile));
  payrollSnapshot = { records: snapshotRecords, employees: [...snapshotEmployees.values()].sort(), warnings: [...warnings] };
  return { filesFound: files.length, mappedEmployees: mapping.size, importedPeriods, warnings, snapshotRecords: snapshotRecords.length };
}

let syncRunning = false;

export function queueOneDrivePayrollSync() {
  if (syncRunning) return false;
  syncRunning = true;
  syncStatus = {
    state: "running", startedAt: new Date().toISOString(), completedAt: null,
    filesFound: 0, filesProcessed: 0, mappedEmployees: 0, importedPeriods: 0,
    currentFile: null, warnings: [], error: null,
  };
  void syncOneDrivePayroll()
    .then((result) => {
      syncStatus = {
        ...syncStatus, state: "completed", completedAt: new Date().toISOString(),
        currentFile: null, ...result, warnings: [...result.warnings],
      };
      console.log("OneDrive payroll synchronization complete", { filesFound: result.filesFound, importedPeriods: result.importedPeriods, snapshotRecords: result.snapshotRecords, warnings: result.warnings.length });
    })
    .catch((error) => {
      syncStatus = {
        ...syncStatus, state: "failed", completedAt: new Date().toISOString(),
        currentFile: null, error: error instanceof Error ? error.message : "Synchronization failed",
      };
      console.error("OneDrive payroll synchronization failed", error);
    })
    .finally(() => {
      syncRunning = false;
    });
  return true;
}

export function startOneDrivePayrollScheduler() {
  if (!isMicrosoftGraphConfigured() || !process.env.MS_ONEDRIVE_USER) return;
  const configured = Number(process.env.PAYROLL_SYNC_INTERVAL_MINUTES || 1440);
  const intervalMs = Math.max(5, Number.isFinite(configured) ? configured : 1440) * 60_000;
  const run = () => queueOneDrivePayrollSync();
  const initial = setTimeout(run, 30_000);
  initial.unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
}

// Reuse the existing protected website connection; no new credentials are introduced.
export async function getOneDriveAccessToken(){return graphToken();}
