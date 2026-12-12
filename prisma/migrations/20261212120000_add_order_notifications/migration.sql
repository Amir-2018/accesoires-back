CREATE TYPE "OrderNotificationType" AS ENUM ('nouvelle_commande', 'changement_statut');

CREATE TABLE "OrderNotification" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "type" "OrderNotificationType" NOT NULL,
    "previousStatus" "OrderStatus",
    "newStatus" "OrderStatus",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),

    CONSTRAINT "OrderNotification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OrderNotification_eventKey_key" ON "OrderNotification"("eventKey");
CREATE INDEX "OrderNotification_recipientId_type_readAt_createdAt_idx"
    ON "OrderNotification"("recipientId", "type", "readAt", "createdAt");
CREATE INDEX "OrderNotification_orderId_type_idx"
    ON "OrderNotification"("orderId", "type");

ALTER TABLE "OrderNotification"
    ADD CONSTRAINT "OrderNotification_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OrderNotification"
    ADD CONSTRAINT "OrderNotification_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
