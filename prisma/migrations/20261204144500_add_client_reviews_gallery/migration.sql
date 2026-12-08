CREATE TYPE "ClientReviewSource" AS ENUM ('facebook', 'whatsapp');

CREATE TABLE "ClientReview" (
    "id" TEXT NOT NULL,
    "source" "ClientReviewSource" NOT NULL,
    "imageKey" TEXT NOT NULL,
    "altText" VARCHAR(240) NOT NULL,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "authorizationConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "privacyReviewed" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientReview_imageKey_key" ON "ClientReview"("imageKey");
CREATE INDEX "ClientReview_isPublished_sortOrder_createdAt_idx" ON "ClientReview"("isPublished", "sortOrder", "createdAt");
