CREATE TABLE IF NOT EXISTS "SchedulingProposal" (
  "id" TEXT NOT NULL,
  "facilityId" TEXT NOT NULL,
  "shiftId" TEXT,
  "createdById" TEXT NOT NULL,
  "reviewedById" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
  "requestText" TEXT,
  "shiftDate" TIMESTAMP(3) NOT NULL,
  "shiftType" "ShiftType" NOT NULL,
  "clinicianRole" "ClinicianRole" NOT NULL,
  "workersNeeded" INTEGER NOT NULL DEFAULT 1,
  "candidateData" JSONB NOT NULL,
  "sourceImportId" TEXT,
  "reviewNote" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SchedulingProposal_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "CoverageCandidateCheck" (
  "id" TEXT NOT NULL,
  "proposalId" TEXT NOT NULL,
  "professionalId" TEXT NOT NULL,
  "candidateName" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "sourceCell" TEXT,
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "respondedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "userId" TEXT,
  "facilityId" TEXT,
  CONSTRAINT "CoverageCandidateCheck_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SchedulingProposal_facilityId_shiftDate_idx" ON "SchedulingProposal"("facilityId", "shiftDate");
CREATE INDEX IF NOT EXISTS "SchedulingProposal_status_createdAt_idx" ON "SchedulingProposal"("status", "createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "CoverageCandidateCheck_proposalId_professionalId_key" ON "CoverageCandidateCheck"("proposalId", "professionalId");
CREATE INDEX IF NOT EXISTS "CoverageCandidateCheck_professionalId_status_idx" ON "CoverageCandidateCheck"("professionalId", "status");
CREATE INDEX IF NOT EXISTS "CoverageCandidateCheck_proposalId_idx" ON "CoverageCandidateCheck"("proposalId");

DO $$ BEGIN
  ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SchedulingProposal" ADD CONSTRAINT "SchedulingProposal_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "SchedulingProposal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_professionalId_fkey" FOREIGN KEY ("professionalId") REFERENCES "ProfessionalProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_facilityId_fkey" FOREIGN KEY ("facilityId") REFERENCES "Facility"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
