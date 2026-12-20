ALTER TABLE "User"
ADD COLUMN "totpSecretEncrypted" TEXT,
ADD COLUMN "totpEnabledAt" TIMESTAMP(3),
ADD COLUMN "totpRecoveryCodesHash" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
