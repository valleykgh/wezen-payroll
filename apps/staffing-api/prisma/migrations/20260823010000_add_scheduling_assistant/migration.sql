CREATE TABLE "SchedulingImport" (
  "id" TEXT NOT NULL, "workbookName" TEXT NOT NULL, "workbookItemId" TEXT,
  "sourceUser" TEXT, "status" TEXT NOT NULL, "sheetNames" JSONB,
  "rowCount" INTEGER NOT NULL DEFAULT 0, "warningCount" INTEGER NOT NULL DEFAULT 0,
  "warningsJson" JSONB, "importedById" TEXT, "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SchedulingImport_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SchedulingAvailability" (
  "id" TEXT NOT NULL, "importId" TEXT NOT NULL, "facilityId" TEXT,
  "sheetName" TEXT NOT NULL, "candidateName" TEXT NOT NULL, "clinicianRole" TEXT,
  "shiftType" "ShiftType" NOT NULL, "shiftTimeLabel" TEXT, "date" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL, "rawValue" TEXT, "fillColor" TEXT, "note" TEXT,
  "sourceCell" TEXT NOT NULL, "sourceRow" INTEGER NOT NULL, "sourceColumn" INTEGER NOT NULL,
  "professionalId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SchedulingAvailability_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SchedulingProposal" (
  "id" TEXT NOT NULL, "facilityId" TEXT NOT NULL, "shiftId" TEXT, "createdById" TEXT NOT NULL,
  "reviewedById" TEXT, "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW', "requestText" TEXT,
  "shiftDate" TIMESTAMP(3) NOT NULL, "shiftType" "ShiftType" NOT NULL,
  "clinicianRole" "ClinicianRole" NOT NULL, "workersNeeded" INTEGER NOT NULL DEFAULT 1,
  "candidateData" JSONB NOT NULL, "sourceImportId" TEXT, "reviewNote" TEXT,
  "reviewedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "SchedulingProposal_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SchedulingImport_importedAt_idx" ON "SchedulingImport"("importedAt");
CREATE INDEX "SchedulingImport_status_idx" ON "SchedulingImport"("status");
CREATE INDEX "SchedulingAvailability_facilityId_date_shiftType_idx" ON "SchedulingAvailability"("facilityId", "date", "shiftType");
CREATE INDEX "SchedulingAvailability_candidateName_idx" ON "SchedulingAvailability"("candidateName");
CREATE INDEX "SchedulingAvailability_importId_idx" ON "SchedulingAvailability"("importId");
CREATE INDEX "SchedulingProposal_facilityId_shiftDate_idx" ON "SchedulingProposal"("facilityId", "shiftDate");
CREATE INDEX "SchedulingProposal_status_createdAt_idx" ON "SchedulingProposal"("status", "createdAt");
ALTER TABLE "SchedulingAvailability" ADD CONSTRAINT "SchedulingAvailability_importId_fkey" FOREIGN KEY ("importId") REFERENCES "SchedulingImport"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SchedulingAvailability" ADD CONSTRAINT "SchedulingAvailability_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SchedulingAvailability" ADD CONSTRAINT "SchedulingAvailability_professionalId_fkey" FOREIGN KEY ("professionalId") REFERENCES "ProfessionalProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
