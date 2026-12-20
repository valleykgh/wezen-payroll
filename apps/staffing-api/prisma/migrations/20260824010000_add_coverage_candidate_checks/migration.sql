CREATE TABLE "CoverageCandidateCheck" (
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
  CONSTRAINT "CoverageCandidateCheck_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CoverageCandidateCheck_proposalId_professionalId_key" ON "CoverageCandidateCheck"("proposalId", "professionalId");
CREATE INDEX "CoverageCandidateCheck_professionalId_status_idx" ON "CoverageCandidateCheck"("professionalId", "status");
CREATE INDEX "CoverageCandidateCheck_proposalId_idx" ON "CoverageCandidateCheck"("proposalId");
ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "SchedulingProposal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CoverageCandidateCheck" ADD CONSTRAINT "CoverageCandidateCheck_professionalId_fkey" FOREIGN KEY ("professionalId") REFERENCES "ProfessionalProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
