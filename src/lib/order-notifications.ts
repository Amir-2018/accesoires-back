import { randomUUID } from "node:crypto";
import type { OrderStatus } from "@prisma/client";
import { HttpError } from "./http.js";

type NewOrderNotificationData = {
  eventKey: string;
  orderId: string;
  recipientId: string;
  type: "nouvelle_commande";
  createdAt: Date;
};

export type NewOrderNotificationStore = {
  findSupervisorIds(): Promise<string[]>;
  createNotifications(notifications: NewOrderNotificationData[]): Promise<void>;
};

export async function recordNewOrderNotifications(store: NewOrderNotificationStore, orderId: string): Promise<void> {
  const supervisorIds = await store.findSupervisorIds();
  if (supervisorIds.length === 0) return;
  const createdAt = new Date();
  await store.createNotifications(supervisorIds.map((recipientId) => ({
    eventKey: `new-order:${orderId}:${recipientId}`,
    orderId,
    recipientId,
    type: "nouvelle_commande",
    createdAt,
  })));
}

export type OrderStatusRecord = {
  id: string;
  reference: string;
  status: OrderStatus;
  clientId: string | null;
};

export type OrderStatusNotificationData = {
  eventKey: string;
  orderId: string;
  recipientId: string;
  type: "changement_statut";
  previousStatus: OrderStatus;
  newStatus: OrderStatus;
  createdAt: Date;
};

export type OrderStatusTransaction = {
  findOrder(reference: string): Promise<OrderStatusRecord | null>;
  updateStatusIfCurrent(orderId: string, currentStatus: OrderStatus, newStatus: OrderStatus): Promise<boolean>;
  createStatusNotification(notification: OrderStatusNotificationData): Promise<void>;
  loadOrder(reference: string): Promise<unknown>;
};

export type OrderStatusRepository = {
  transaction<T>(work: (tx: OrderStatusTransaction) => Promise<T>): Promise<T>;
};

export async function persistOrderStatus(
  repository: OrderStatusRepository,
  reference: string,
  newStatus: OrderStatus,
): Promise<unknown> {
  return repository.transaction(async (tx) => {
    const order = await tx.findOrder(reference);
    if (!order) throw new HttpError(404, "Commande introuvable.");

    if (order.status !== newStatus) {
      const updated = await tx.updateStatusIfCurrent(order.id, order.status, newStatus);
      if (!updated) throw new HttpError(409, "La commande a été modifiée. Rechargez-la avant de réessayer.");
      if (order.clientId) {
        await tx.createStatusNotification({
          eventKey: `status:${order.id}:${randomUUID()}:${order.clientId}`,
          orderId: order.id,
          recipientId: order.clientId,
          type: "changement_statut",
          previousStatus: order.status,
          newStatus,
          createdAt: new Date(),
        });
      }
    }

    return tx.loadOrder(reference);
  });
}

