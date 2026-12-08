import assert from "node:assert/strict";
import { once } from "node:events";
import bcrypt from "bcryptjs";
import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import { test } from "node:test";
import { createSupervisorRegistrationRouter, type SupervisorRegistrationStore, type SupervisorRegistrationUser } from "../routes/auth.js";
import { createAccessToken } from "../middleware/auth.js";
import { config } from "../config.js";
import { errorHandler } from "./http.js";

type StoredSupervisor = SupervisorRegistrationUser & { passwordHash: string };

class MemorySupervisors implements SupervisorRegistrationStore {
  readonly users: StoredSupervisor[] = [];

  async findExisting(email: string, username: string) {
    return this.users.some((user) => user.email === email || user.username === username);
  }

  async create(data: { username: string; email: string; passwordHash: string }): Promise<SupervisorRegistrationUser> {
    const user: StoredSupervisor = {
      id: `supervisor-${this.users.length + 1}`,
      ...data,
      role: "supervisor",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    this.users.push(user);
    const { passwordHash: _passwordHash, ...publicUser } = user;
    return publicUser;
  }
}

async function createFixture() {
  const store = new MemorySupervisors();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth/supervisors", createSupervisorRegistrationRouter(store));
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    store,
    url: `http://127.0.0.1:${address.port}/api/auth/supervisors`,
    server,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function cookieFor(role: "client" | "supervisor") {
  return `${config.cookieName}=${await createAccessToken(`test-${role}`, role)}`;
}

test("supervisor creation requires a supervisor session and never accepts a caller-selected role", async () => {
  const fixture = await createFixture();
  const body = {
    username: "supervisor-two",
    email: "supervisor-two@example.test",
    password: "a-strong-local-password",
  };

  try {
    assert.equal((await fetch(fixture.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status, 401);
    assert.equal((await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await cookieFor("client") },
      body: JSON.stringify(body),
    })).status, 403);
    assert.equal((await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await cookieFor("supervisor") },
      body: JSON.stringify({ ...body, role: "supervisor" }),
    })).status, 400);
    assert.equal(fixture.store.users.length, 0);

    const response = await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await cookieFor("supervisor") },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    const payload = await response.json() as { user: Record<string, unknown> };
    assert.equal(payload.user.role, "supervisor");
    assert.equal("passwordHash" in payload.user, false);
    assert.equal(await bcrypt.compare(body.password, fixture.store.users[0].passwordHash), true);

    const duplicateResponse = await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await cookieFor("supervisor") },
      body: JSON.stringify(body),
    });
    assert.equal(duplicateResponse.status, 409);
    assert.equal(fixture.store.users.length, 1);
  } finally {
    await fixture.close();
  }
});
