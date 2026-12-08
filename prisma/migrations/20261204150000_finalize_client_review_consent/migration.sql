ALTER TABLE "ClientReview"
ADD COLUMN IF NOT EXISTS "consentConfirmedAt" TIMESTAMP(3);

UPDATE "ClientReview" SET "isPublished" = false;

ALTER TABLE "ClientReview"
DROP COLUMN IF EXISTS "authorizationConfirmed";

ALTER TABLE "ClientReview"
DROP COLUMN IF EXISTS "privacyReviewed";
