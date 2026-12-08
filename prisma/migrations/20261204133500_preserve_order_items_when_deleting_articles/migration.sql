ALTER TABLE "OrderItem" DROP CONSTRAINT "OrderItem_articleId_fkey";

ALTER TABLE "OrderItem" ALTER COLUMN "articleId" DROP NOT NULL;

ALTER TABLE "OrderItem"
ADD CONSTRAINT "OrderItem_articleId_fkey"
FOREIGN KEY ("articleId") REFERENCES "Article"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
