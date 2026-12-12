import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import type { OrderNotificationType, OrderStatus } from "@prisma/client";
import { test } from "node:test";
import { config } from "../config.js";
import { createAccessToken } from "../middleware/auth.js";
import { persistOrderStatus, recordNewOrderNotifications, type NewOrderNotificationStore, type OrderStatusNotificationData, type OrderStatusRepository, type OrderStatusTransaction } from "./order-notifications.js";
import { errorHandler } from "./http.js";
import { createOrderNotificationsRouter, orderNotificationsQuerySchema, type OrderNotificationReader, type OrderNotificationRecord } from "../routes/notifications.js";
import { createOrderStatusRouter } from "../routes/orders.js";

type Notification = {
  id: string;
  eventKey: string;
  orderId: string;
  orderReference: string;
  clientNom: string;
  recipientId: string;
  type: OrderNotificationType;
  previousStatus?: OrderStatus;
  newStatus?: OrderStatus;
  createdAt: Date;
  readAt: Date | null;
};

class MemoryNotificationReader implements OrderNotificationReader {
  readonly notifications: Notification[];
  onMark?: (receivedBefore: Date) => void | Promise<void>;

  constructor(notifications: Notification[] = []) {
    this.notifications = notifications;
  }

  async unreadCount(recipientId: string, type: OrderNotificationType) {
    return this.notifications.filter((notification) =>
      notification.recipientId === recipientId && notification.type === type && notification.readAt === null,
    ).length;
  }

  async list(recipientId: string, type: OrderNotificationType, limit: number, offset: number): Promise<OrderNotificationRecord[]> {
    return this.notifications
      .filter((entry) => entry.recipientId === recipientId && entry.type === type)
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id))
      .slice(offset, offset + limit)
      .map(({ id, type: notificationType, orderReference, clientNom, previousStatus, newStatus, createdAt, readAt }) => ({
        id,
        type: notificationType,
        orderReference,
        clientNom,
        previousStatus: previousStatus ?? null,
        status: newStatus ?? null,
        createdAt,
        readAt,
      }));
  }

  async markReceivedAsReadAndCount(recipientId: string, type: OrderNotificationType, receivedBefore: Date) {
    await this.onMark?.(receivedBefore);
    for (const notification of this.notifications) {
      if (
        notification.recipientId === recipientId
        && notification.type === type
        && notification.readAt === null
        && notification.createdAt <= receivedBefore
      ) {
        notification.readAt = new Date();
      }
    }
    return this.unreadCount(recipientId, type);
  }
}

function notification(overrides: Partial<Notification> = {}): Notification {
  const eventKey = overrides.eventKey ?? `event-${Math.random()}`;
  return {
    id: overrides.id ?? eventKey,
    eventKey,
    orderId: "order-1",
    orderReference: "CMD-001",
    clientNom: "Client test",
    recipientId: "user-1",
    type: "nouvelle_commande",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    readAt: null,
    ...overrides,
  };
}

async function cookieFor(userId: string, role: "client" | "agent" | "supervisor") {
  return `${config.cookieName}=${await createAccessToken(userId, role)}`;
}

async function createNotificationFixture(reader: OrderNotificationReader) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/notifications", createOrderNotificationsRouter(reader));
  app.use(errorHandler);
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}/api/notifications/orders`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

class MemoryOrderCreation implements NewOrderNotificationStore {
  readonly orders: { id: string; clientId: string | null }[] = [];
  readonly notifications: Notification[] = [];
  readonly supervisorIds = ["supervisor-a", "supervisor-b"];
  failNotificationWrite = false;

  async findSupervisorIds() {
    return this.supervisorIds;
  }

  async createNotifications(rows: Parameters<NewOrderNotificationStore["createNotifications"]>[0]) {
    if (this.failNotificationWrite) throw new Error("simulated database failure");
    const existing = new Set(this.notifications.map((row) => row.eventKey));
    if (rows.some((row) => existing.has(row.eventKey)) || new Set(rows.map((row) => row.eventKey)).size !== rows.length) {
      throw new Error("duplicate notification event key");
    }
    this.notifications.push(...rows.map((row) => ({ ...row, id: row.eventKey, orderReference: row.orderId, clientNom: "", readAt: null })));
  }

  async createOrder(clientId: string | null, orderId: string) {
    const previousOrders = this.orders.slice();
    const previousNotifications = this.notifications.slice();
    try {
      this.orders.push({ id: orderId, clientId });
      await recordNewOrderNotifications(this, orderId);
    } catch (error) {
      this.orders.splice(0, this.orders.length, ...previousOrders);
      this.notifications.splice(0, this.notifications.length, ...previousNotifications);
      throw error;
    }
  }
}

type MemoryOrder = { id: string; reference: string; status: OrderStatus; clientId: string | null };

class MemoryOrderStatusRepository implements OrderStatusRepository {
  readonly orders = new Map<string, MemoryOrder>();
  readonly notifications: OrderStatusNotificationData[] = [];
  failNotificationWrite = false;
  failStatusUpdate = false;

  async transaction<T>(work: (tx: OrderStatusTransaction) => Promise<T>): Promise<T> {
    const beforeOrders = new Map([...this.orders].map(([key, value]) => [key, { ...value }]));
    const beforeNotifications = this.notifications.slice();
    const tx: OrderStatusTransaction = {
      findOrder: async (reference) => {
        const order = this.orders.get(reference);
        return order ? { ...order } : null;
      },
      updateStatusIfCurrent: async (orderId, currentStatus, newStatus) => {
        if (this.failStatusUpdate) return false;
        const order = [...this.orders.values()].find((candidate) => candidate.id === orderId);
        if (!order || order.status !== currentStatus) return false;
        order.status = newStatus;
        return true;
      },
      createStatusNotification: async (data) => {
        if (this.failNotificationWrite) throw new Error("simulated database failure");
        this.notifications.push(data);
      },
      loadOrder: async (reference) => {
        const order = this.orders.get(reference);
        if (!order) throw new Error("order disappeared");
        return { ...order };
      },
    };

    try {
      return await work(tx);
    } catch (error) {
      this.orders.clear();
      beforeOrders.forEach((order, reference) => this.orders.set(reference, order));
      this.notifications.splice(0, this.notifications.length, ...beforeNotifications);
      throw error;
    }
  }
}

async function createStatusFixture(repository: OrderStatusRepository) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/orders", createOrderStatusRouter(repository));
  app.use(errorHandler);
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}/api/orders/order-ref/status`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

test("notification endpoints require a client or supervisor session", async () => {
  const fixture = await createNotificationFixture(new MemoryNotificationReader());
  try {
    assert.equal((await fetch(fixture.url)).status, 401);
    assert.equal((await fetch(fixture.url, { headers: { cookie: await cookieFor("agent-1", "agent") } })).status, 403);
    assert.equal((await fetch(fixture.url, { headers: { cookie: await cookieFor("client-1", "client") } })).status, 200);
  } finally {
    await fixture.close();
  }
});

test("unread counts are role-specific and isolated to the authenticated recipient", async () => {
  const reader = new MemoryNotificationReader([
    notification({ recipientId: "supervisor-1", type: "nouvelle_commande" }),
    notification({ recipientId: "supervisor-1", type: "nouvelle_commande", eventKey: "event-2" }),
    notification({ recipientId: "supervisor-2", type: "nouvelle_commande", eventKey: "event-3" }),
    notification({
      recipientId: "client-1",
      type: "changement_statut",
      eventKey: "event-4",
      previousStatus: "en_attente",
      newStatus: "validee",
    }),
    notification({ recipientId: "client-2", type: "changement_statut", eventKey: "event-5" }),
    notification({ recipientId: "supervisor-1", type: "changement_statut", eventKey: "event-6" }),
  ]);
  const fixture = await createNotificationFixture(reader);
  try {
    const supervisorResponse = await fetch(fixture.url, { headers: { cookie: await cookieFor("supervisor-1", "supervisor") } });
    const supervisorData = await supervisorResponse.json() as { unreadCount: number; notifications: { clientNom?: string; type: string; previousStatus: string | null; status: string | null }[]; nextOffset: number | null };
    assert.equal(supervisorData.unreadCount, 2);
    assert.equal(supervisorData.notifications.length, 2);
    assert.equal(supervisorData.notifications[0].clientNom, "Client test");
    assert.equal(supervisorData.notifications[0].type, "new-order");
    assert.equal(supervisorData.notifications[0].previousStatus, null);
    assert.equal(supervisorData.notifications[0].status, null);
    assert.equal(supervisorData.nextOffset, null);
    const clientResponse = await fetch(fixture.url, { headers: { cookie: await cookieFor("client-1", "client") } });
    const clientData = await clientResponse.json() as {
      unreadCount: number;
      notifications: { clientNom?: string; type: string; previousStatus: string | null; status: string | null; createdAt: string; isRead: boolean }[];
    };
    assert.equal(clientData.unreadCount, 1);
    assert.equal(clientData.notifications[0].type, "order-status-changed");
    assert.equal("clientNom" in clientData.notifications[0], false);
    assert.equal(clientData.notifications[0].previousStatus, "en-attente");
    assert.equal(clientData.notifications[0].status, "validee");
    assert.equal(clientData.notifications[0].createdAt, "2026-12-01T10:00:00.000Z");
    assert.equal(clientData.notifications[0].isRead, false);
    const emptyResponse = await fetch(fixture.url, { headers: { cookie: await cookieFor("client-empty", "client") } });
    assert.deepEqual(await emptyResponse.json(), { unreadCount: 0, notifications: [], nextOffset: null });
  } finally {
    await fixture.close();
  }
});

test("notification query pagination validates bounds and uses stable descending order", async () => {
  assert.deepEqual(orderNotificationsQuerySchema.parse({}), {});
  assert.deepEqual(orderNotificationsQuerySchema.parse({ limit: "50", offset: "0" }), { limit: 50, offset: 0 });
  for (const query of [
    { limit: "0" },
    { limit: "51" },
    { limit: "-1" },
    { limit: "10.5" },
    { limit: "abc" },
    { offset: "-1" },
    { offset: "1.5" },
    { offset: "9007199254740992" },
    { extra: "1" },
  ]) {
    assert.equal(orderNotificationsQuerySchema.safeParse(query).success, false);
  }

  const sameDate = new Date("2026-12-01T10:00:00.000Z");
  const rows = Array.from({ length: 12 }, (_, index) => notification({
    id: `notification-${String(index).padStart(2, "0")}`,
    eventKey: `event-${index}`,
    recipientId: "supervisor-1",
    createdAt: index < 3 ? new Date(sameDate.getTime() + 1000) : sameDate,
    clientNom: `Client ${index}`,
  }));
  const fixture = await createNotificationFixture(new MemoryNotificationReader(rows));
  try {
    const cookie = await cookieFor("supervisor-1", "supervisor");
    const firstResponse = await fetch(`${fixture.url}?limit=10&offset=0`, { headers: { cookie } });
    const first = await firstResponse.json() as { unreadCount: number; notifications: { id: string }[]; nextOffset: number | null };
    assert.equal(first.unreadCount, 12);
    assert.equal(first.notifications.length, 10);
    assert.deepEqual(first.notifications.map(({ id }) => id), [
      "notification-02", "notification-01", "notification-00",
      "notification-11", "notification-10", "notification-09", "notification-08", "notification-07", "notification-06", "notification-05",
    ]);
    assert.equal(first.nextOffset, 10);

    const nextResponse = await fetch(`${fixture.url}?limit=10&offset=${first.nextOffset}`, { headers: { cookie } });
    const next = await nextResponse.json() as { notifications: { id: string }[]; nextOffset: number | null };
    assert.deepEqual(next.notifications.map(({ id }) => id), ["notification-04", "notification-03"]);
    assert.equal(next.nextOffset, null);

    const defaultResponse = await fetch(fixture.url, { headers: { cookie } });
    assert.equal((await defaultResponse.json() as { notifications: unknown[] }).notifications.length, 10);
    assert.equal((await fetch(`${fixture.url}?limit=51`, { headers: { cookie } })).status, 400);
  } finally {
    await fixture.close();
  }
});

test("marking notifications read is recipient-scoped and idempotent", async () => {
  const reader = new MemoryNotificationReader([
    notification({ recipientId: "supervisor-1", type: "nouvelle_commande" }),
    notification({ recipientId: "supervisor-1", type: "nouvelle_commande", eventKey: "event-2" }),
    notification({ recipientId: "supervisor-2", type: "nouvelle_commande", eventKey: "event-3" }),
    notification({ recipientId: "supervisor-1", type: "changement_statut", eventKey: "event-4" }),
  ]);
  const fixture = await createNotificationFixture(reader);
  try {
    const cookie = await cookieFor("supervisor-1", "supervisor");
    const first = await fetch(`${fixture.url}/read`, { method: "POST", headers: { cookie } });
    assert.deepEqual(await first.json(), { unreadCount: 0 });
    const second = await fetch(`${fixture.url}/read`, { method: "POST", headers: { cookie } });
    assert.deepEqual(await second.json(), { unreadCount: 0 });
    assert.equal(await reader.unreadCount("supervisor-2", "nouvelle_commande"), 1);
    assert.equal(await reader.unreadCount("supervisor-1", "changement_statut"), 1);
  } finally {
    await fixture.close();
  }
});

test("client read requests leave other clients' and supervisors' notifications unread", async () => {
  const reader = new MemoryNotificationReader([
    notification({ recipientId: "client-1", type: "changement_statut" }),
    notification({ recipientId: "client-2", type: "changement_statut", eventKey: "event-other-client" }),
    notification({ recipientId: "supervisor-1", type: "nouvelle_commande", eventKey: "event-supervisor" }),
  ]);
  const fixture = await createNotificationFixture(reader);
  try {
    const response = await fetch(`${fixture.url}/read`, {
      method: "POST",
      headers: { cookie: await cookieFor("client-1", "client") },
    });
    assert.deepEqual(await response.json(), { unreadCount: 0 });
    assert.equal(await reader.unreadCount("client-2", "changement_statut"), 1);
    assert.equal(await reader.unreadCount("supervisor-1", "nouvelle_commande"), 1);
  } finally {
    await fixture.close();
  }
});

test("notifications arriving after a read request starts remain unread", async () => {
  const reader = new MemoryNotificationReader([notification()]);
  reader.onMark = (receivedBefore) => {
    reader.notifications.push(notification({
      eventKey: "arrived-during-read",
      createdAt: new Date(receivedBefore.getTime() + 1000),
    }));
  };
  const fixture = await createNotificationFixture(reader);
  try {
    const response = await fetch(`${fixture.url}/read`, {
      method: "POST",
      headers: { cookie: await cookieFor("user-1", "supervisor") },
    });
    assert.deepEqual(await response.json(), { unreadCount: 1 });
  } finally {
    await fixture.close();
  }
});

test("new-order notifications are delivered independently for client and guest orders", async () => {
  const store = new MemoryOrderCreation();
  await store.createOrder("client-1", "order-client");
  await store.createOrder(null, "order-guest");
  assert.equal(store.notifications.length, 4);
  assert.equal(store.notifications.filter((row) => row.orderId === "order-client").length, 2);
  assert.equal(store.notifications.filter((row) => row.orderId === "order-guest").length, 2);
  assert.equal(new Set(store.notifications.map((row) => row.eventKey)).size, 4);
  await assert.rejects(recordNewOrderNotifications(store, "order-client"));
  assert.equal(store.notifications.length, 4);

  store.failNotificationWrite = true;
  await assert.rejects(store.createOrder(null, "order-failed"));
  assert.equal(store.orders.some((order) => order.id === "order-failed"), false);
  assert.equal(store.notifications.length, 4);
});

test("persisted status changes notify only the owning account and skip unchanged or guest orders", async () => {
  const repository = new MemoryOrderStatusRepository();
  repository.orders.set("order-ref", { id: "order-1", reference: "order-ref", status: "en_attente", clientId: "client-1" });
  repository.orders.set("guest-ref", { id: "order-2", reference: "guest-ref", status: "en_attente", clientId: null });

  await persistOrderStatus(repository, "order-ref", "validee");
  assert.equal(repository.orders.get("order-ref")?.status, "validee");
  assert.equal(repository.notifications.length, 1);
  assert.equal(repository.notifications[0].recipientId, "client-1");
  assert.equal(repository.notifications[0].previousStatus, "en_attente");
  assert.equal(repository.notifications[0].newStatus, "validee");

  await persistOrderStatus(repository, "order-ref", "validee");
  await persistOrderStatus(repository, "guest-ref", "validee");
  assert.equal(repository.notifications.length, 1);
});

test("status notification failures roll back the status transition", async () => {
  const repository = new MemoryOrderStatusRepository();
  repository.orders.set("order-ref", { id: "order-1", reference: "order-ref", status: "en_attente", clientId: "client-1" });
  repository.failNotificationWrite = true;

  await assert.rejects(persistOrderStatus(repository, "order-ref", "expediee"));
  assert.equal(repository.orders.get("order-ref")?.status, "en_attente");
  assert.equal(repository.notifications.length, 0);

  repository.failNotificationWrite = false;
  repository.failStatusUpdate = true;
  await assert.rejects(persistOrderStatus(repository, "order-ref", "expediee"));
  assert.equal(repository.orders.get("order-ref")?.status, "en_attente");
  assert.equal(repository.notifications.length, 0);
});

test("status route requires a supervisor and returns 404 for missing orders", async () => {
  const repository = new MemoryOrderStatusRepository();
  repository.orders.set("order-ref", { id: "order-1", reference: "order-ref", status: "en_attente", clientId: "client-1" });
  const fixture = await createStatusFixture(repository);
  const request = (cookie?: string) => fetch(fixture.url, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ status: "validee" }),
  });
  try {
    assert.equal((await request()).status, 401);
    assert.equal((await request(await cookieFor("client-1", "client"))).status, 403);
    assert.equal((await request(await cookieFor("agent-1", "agent"))).status, 403);
    const response = await request(await cookieFor("supervisor-1", "supervisor"));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { order: { status: string } }).order.status, "validee");

    const missingResponse = await fetch(fixture.url.replace("order-ref", "missing-ref"), {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: await cookieFor("supervisor-1", "supervisor") },
      body: JSON.stringify({ status: "livree" }),
    });
    assert.equal(missingResponse.status, 404);
  } finally {
    await fixture.close();
  }
});
