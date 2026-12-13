import assert from "node:assert/strict";
import { once } from "node:events";
import bcrypt from "bcryptjs";
import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import { test } from "node:test";
import {
  createClientSelfServiceRouter,
  createLoginRouter,
  type ClientProfile,
  type ClientSelfServiceStore,
  type LoginStore,
} from "../routes/auth.js";
import { createAccessToken } from "../middleware/auth.js";
import { config } from "../config.js";
import { errorHandler } from "./http.js";

type StoredUser = ClientProfile & { passwordHash: string };

class MemoryUsers implements ClientSelfServiceStore, LoginStore {
  readonly users = new Map<string, StoredUser>();

  async add(id: string, role: ClientProfile["role"], password: string) {
    const now = new Date("2026-12-12T10:00:00.000Z");
    this.users.set(id, {
      id,
      username: `user-${id}`,
      email: `${id}@example.test`,
      role,
      createdAt: now,
      updatedAt: now,
      passwordHash: await bcrypt.hash(password, 4),
    });
  }

  async findProfile(userId: string) {
    const user = this.users.get(userId);
    if (!user) return null;
    const { passwordHash: _passwordHash, ...profile } = user;
    return profile;
  }

  async findPasswordHash(userId: string) {
    const user = this.users.get(userId);
    return user ? { passwordHash: user.passwordHash } : null;
  }

  async findByIdentifier(identifier: string) {
    return Array.from(this.users.values()).find(
      (user) => user.email === identifier || user.username === identifier,
    ) ?? null;
  }

  async updatePasswordHash(userId: string, currentPasswordHash: string, newPasswordHash: string) {
    const user = this.users.get(userId);
    if (!user || user.passwordHash !== currentPasswordHash) return false;
    user.passwordHash = newPasswordHash;
    user.updatedAt = new Date();
    return true;
  }
}

async function createFixture() {
  const store = new MemoryUsers();
  await store.add("client-one", "client", "old-password");
  await store.add("client-two", "client", "old-password");
  await store.add("supervisor-one", "supervisor", "old-password");

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth", createClientSelfServiceRouter(store));
  app.use("/api/auth/login", createLoginRouter(store));
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    store,
    url: `http://127.0.0.1:${address.port}/api/auth`,
    server,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function cookieFor(userId: string, role: ClientProfile["role"]) {
  return `${config.cookieName}=${await createAccessToken(userId, role)}`;
}

test("client profile is authenticated, client-only, and excludes sensitive fields", async () => {
  const fixture = await createFixture();
  try {
    assert.equal((await fetch(`${fixture.url}/me`)).status, 401);
    assert.equal((await fetch(`${fixture.url}/me`, {
      headers: { cookie: await cookieFor("supervisor-one", "supervisor") },
    })).status, 403);

    const response = await fetch(`${fixture.url}/me`, {
      headers: { cookie: await cookieFor("client-one", "client") },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      user: {
        id: "client-one",
        username: "user-client-one",
        email: "client-one@example.test",
        role: "client",
        createdAt: "2026-12-12T10:00:00.000Z",
        updatedAt: "2026-12-12T10:00:00.000Z",
      },
    });
  } finally {
    await fixture.close();
  }
});

test("password changes validate inputs and update only the authenticated client without the old password", async () => {
  const fixture = await createFixture();
  const url = `${fixture.url}/change-password`;
  const clientCookie = await cookieFor("client-one", "client");
  const otherUserHash = fixture.store.users.get("client-two")!.passwordHash;
  const headers = { "content-type": "application/json", cookie: clientCookie };
  const post = (body: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });

  try {
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await fetch(url, {
      method: "POST",
      headers: { ...headers, cookie: await cookieFor("supervisor-one", "supervisor") },
      body: JSON.stringify({ newPassword: "new-password" }),
    })).status, 403);
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ newPassword: "short" })).status, 400);
    assert.equal((await post({ newPassword: "a".repeat(101) })).status, 400);
    assert.equal((await post({ newPassword: "new-password", currentPassword: "old-password" })).status, 400);
    assert.equal((await post({
      newPassword: "new-password",
      userId: "client-two",
    })).status, 400);

    const response = await post({ newPassword: "new-password" });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    const updatedUser = fixture.store.users.get("client-one")!;
    assert.equal(await bcrypt.compare("new-password", updatedUser.passwordHash), true);
    assert.equal(await bcrypt.compare("old-password", updatedUser.passwordHash), false);
    assert.equal(fixture.store.users.get("client-two")!.passwordHash, otherUserHash);
    assert.equal(await bcrypt.compare("old-password", otherUserHash), true);

    const login = (password: string) => fetch(`${fixture.url}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "client-one@example.test", password }),
    });
    const newPasswordLogin = await login("new-password");
    assert.equal(newPasswordLogin.status, 200);
    const loginPayload = await newPasswordLogin.json() as { user: Record<string, unknown> };
    assert.equal(loginPayload.user.id, "client-one");
    assert.equal("passwordHash" in loginPayload.user, false);
    assert.equal((await login("old-password")).status, 401);

    const maxLengthPassword = "a".repeat(100);
    const maxLengthResponse = await fetch(url, {
      method: "POST",
      headers: { ...headers, cookie: await cookieFor("client-two", "client") },
      body: JSON.stringify({ newPassword: maxLengthPassword }),
    });
    assert.equal(maxLengthResponse.status, 204);
    assert.equal(await bcrypt.compare(maxLengthPassword, fixture.store.users.get("client-two")!.passwordHash), true);
  } finally {
    await fixture.close();
  }
});
