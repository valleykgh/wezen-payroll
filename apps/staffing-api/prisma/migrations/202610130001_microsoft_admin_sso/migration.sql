CREATE TABLE IF NOT EXISTS "MicrosoftAdminIdentity" (
 "id" TEXT PRIMARY KEY,"version" TEXT NOT NULL,"tenantId" TEXT NOT NULL,"objectId" TEXT NOT NULL,
 "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
 "enabled" BOOLEAN NOT NULL DEFAULT TRUE,"updatedBy" TEXT NOT NULL,
 "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE("tenantId","objectId")
);
CREATE TABLE IF NOT EXISTS "MicrosoftLoginChallenge" (
 "id" TEXT PRIMARY KEY,"nonceHash" TEXT NOT NULL,"returnTo" TEXT NOT NULL,
 "expiresAt" TIMESTAMPTZ NOT NULL,"consumedAt" TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS "MicrosoftLoginChallenge_expiry" ON "MicrosoftLoginChallenge"("expiresAt");
