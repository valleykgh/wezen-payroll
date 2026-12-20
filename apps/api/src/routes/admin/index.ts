import express from "express";

import facilitiesRoutes from "./facilities";
import employeesRoutes from "./employees";
import loansRoutes from "./loans";
import billingExportRoutes from "./billingExport";
import timeEntriesRoutes from "./timeEntries";
import payrollPreviewRoutes from "./payrollPreview";
import payrollRunsRoutes from "./payrollRuns";
import payrollRoutes from "./payroll";
import utilsRoutes from "./utils";
import adminUsersRoutes from "./adminUsers";
import exceptionsRoutes from "./exceptions";
import systemRoutes from "./system";
import payrollImportsRoutes from "./payrollImports";
import paystubGeneratorRoutes from "./paystubGenerator";

import customerWorkbookRoutes from "./customerWorkbooks";

const router = express.Router();

// This router scopes auth to its own prefix and must precede legacy global middleware.
router.use("/", customerWorkbookRoutes);

router.use("/", facilitiesRoutes);
router.use("/", employeesRoutes);
router.use("/", loansRoutes);
router.use("/", billingExportRoutes);
router.use("/", timeEntriesRoutes);
router.use("/", payrollPreviewRoutes);
router.use("/", payrollRunsRoutes);
router.use("/", payrollRoutes);
router.use("/", utilsRoutes);
router.use("/", adminUsersRoutes);
router.use("/", exceptionsRoutes);
router.use("/", systemRoutes);
router.use("/", payrollImportsRoutes);
router.use("/", paystubGeneratorRoutes);

export default router;
