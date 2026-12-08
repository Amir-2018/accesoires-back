ALTER TABLE "ClientReview" ADD COLUMN "consentConfirmedAt" TIMESTAMP(3);

UPDATE "ClientReview" SET "isPublished" = false;

ALTER TABLE "ClientReview" DROP COLUMN "authorizationConfirmed";
ALTER TABLE "ClientReview" DROP COLUMN "privacyReviewed";
