CREATE TYPE "AchEnrollmentStatus" AS ENUM ('NOT_REQUESTED', 'REQUESTED', 'SUBMITTED', 'VERIFIED', 'REJECTED', 'UPDATE_REQUESTED');
ALTER TYPE "DocumentCategory" ADD VALUE 'ACH';

CREATE TYPE "NotificationType_new" AS ENUM ('SHIFT_APPROVED', 'SHIFT_REJECTED', 'DOCUMENT_REJECTED', 'DNR_BLOCK', 'GENERAL', 'ACH_ENROLLMENT_REQUESTED', 'ACH_ENROLLMENT_SUBMITTED', 'ACH_ENROLLMENT_UPDATE_REQUESTED');
ALTER TABLE "WorkerNotification" ALTER COLUMN "type" TYPE "NotificationType_new" USING ("type"::text::"NotificationType_new");
ALTER TABLE "FacilityNotification" ALTER COLUMN "type" TYPE "NotificationType_new" USING ("type"::text::"NotificationType_new");
ALTER TABLE "AdminNotification" ALTER COLUMN "type" TYPE "NotificationType_new" USING ("type"::text::"NotificationType_new");
DROP TYPE "NotificationType";
ALTER TYPE "NotificationType_new" RENAME TO "NotificationType";

CREATE TABLE "AchEnrollment" (
  "id" TEXT NOT NULL,
  "professionalId" TEXT NOT NULL,
  "status" "AchEnrollmentStatus" NOT NULL DEFAULT 'NOT_REQUESTED',
  "requestedAt" TIMESTAMP(3),
  "submittedAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3),
  "verifiedByUserId" TEXT,
  "rejectedAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AchEnrollment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AchEnrollment_professionalId_key" ON "AchEnrollment"("professionalId");
CREATE INDEX "AchEnrollment_status_idx" ON "AchEnrollment"("status");
ALTER TABLE "AchEnrollment" ADD CONSTRAINT "AchEnrollment_professionalId_fkey" FOREIGN KEY ("professionalId") REFERENCES "ProfessionalProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AchAuditEvent" (
  "id" TEXT NOT NULL,
  "enrollmentId" TEXT NOT NULL,
  "actorUserId" TEXT,
  "action" TEXT NOT NULL,
  "metadataJson" JSONB,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AchAuditEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AchAuditEvent_enrollmentId_createdAt_idx" ON "AchAuditEvent"("enrollmentId", "createdAt");
ALTER TABLE "AchAuditEvent" ADD CONSTRAINT "AchAuditEvent_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "AchEnrollment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AchAuditEvent" ADD CONSTRAINT "AchAuditEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
