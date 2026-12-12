import { Router } from "express";
import type { OrderNotificationType, OrderStatus } from "@prisma/client";
import { z } from "zod";
import { asyncHandler } from "../lib/http.js";
import { prisma } from "../lib/prisma.js";
import { authenticate, requireRoles } from "../middleware/auth.js";

export type OrderNotificationRecord = {
  id: string;
  type: OrderNotificationType;
  orderReference: string;
  clientNom: string;
  previousStatus: OrderStatus | null;
  status: OrderStatus | null;
  createdAt: Date;
  readAt: Date | null;
};

export type OrderNotificationReader = {
  unreadCount(recipientId: string, type: OrderNotificationType): Promise<number>;
  list(
    recipientId: string,
    type: OrderNotificationType,
    limit: number,
    offset: number,
  ): Promise<OrderNotificationRecord[]>;
  markReceivedAsReadAndCount(
    recipientId: string,
    type: OrderNotificationType,
    receivedBefore: Date,
  ): Promise<number>;
};

const queryInteger = z.string().regex(/^\d+$/).transform(Number)
  .pipe(z.number().int().max(Number.MAX_SAFE_INTEGER));
export const orderNotificationsQuerySchema = z.object({
  limit: queryInteger.pipe(z.number().min(1).max(50)).optional(),
  offset: queryInteger.optional(),
}).strict();

const prismaReader: OrderNotificationReader = {
  unreadCount: (recipientId, type) => prisma.orderNotification.count({
    where: { recipientId, type, readAt: null },
  }),
  list: async (recipientId, type, limit, offset) => {
    const notifications = await prisma.orderNotification.findMany({
      where: { recipientId, type },
      include: { order: { select: { reference: true, clientNom: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      skip: offset,
    });
    return notifications.map((notification) => ({
      id: notification.id,
      type: notification.type,
      orderReference: notification.order.reference,
      clientNom: notification.order.clientNom,
      previousStatus: notification.previousStatus,
      status: notification.newStatus,
      createdAt: notification.createdAt,
      readAt: notification.readAt,
    }));
  },
  markReceivedAsReadAndCount: (recipientId, type, receivedBefore) => prisma.$transaction(async (tx) => {
    await tx.orderNotification.updateMany({
      where: { recipientId, type, readAt: null, createdAt: { lte: receivedBefore } },
      data: { readAt: new Date() },
    });
    return tx.orderNotification.count({ where: { recipientId, type, readAt: null } });
  }),
};

export function createOrderNotificationsRouter(reader: OrderNotificationReader = prismaReader) {
  const router = Router();

  router.use(authenticate, requireRoles("supervisor", "client"));

  router.get("/orders", asyncHandler(async (req, res) => {
    const input = orderNotificationsQuerySchema.parse(req.query);
    const limit = input.limit ?? 10;
    const offset = input.offset ?? 0;
    const type: OrderNotificationType = req.auth!.role === "supervisor" ? "nouvelle_commande" : "changement_statut";
    const [unreadCount, rows] = await Promise.all([
      reader.unreadCount(req.auth!.userId, type),
      reader.list(req.auth!.userId, type, limit + 1, offset),
    ]);
    const hasMore = rows.length > limit;
    const notifications = rows.slice(0, limit).map((notification) => ({
      id: notification.id,
      type: notification.type === "nouvelle_commande" ? "new-order" : "order-status-changed",
      orderReference: notification.orderReference,
      ...(req.auth!.role === "supervisor" ? { clientNom: notification.clientNom } : {}),
      previousStatus: notification.previousStatus ? String(notification.previousStatus).replace("_", "-") : null,
      status: notification.status ? String(notification.status).replace("_", "-") : null,
      createdAt: notification.createdAt.toISOString(),
      isRead: notification.readAt !== null,
    }));
    res.json({
      unreadCount,
      notifications,
      nextOffset: hasMore ? offset + limit : null,
    });
  }));

  router.post("/orders/read", asyncHandler(async (req, res) => {
    const receivedBefore = new Date();
    const type: OrderNotificationType = req.auth!.role === "supervisor" ? "nouvelle_commande" : "changement_statut";
    const unreadCount = await reader.markReceivedAsReadAndCount(req.auth!.userId, type, receivedBefore);
    res.json({ unreadCount });
  }));

  return router;
}

export default createOrderNotificationsRouter();
