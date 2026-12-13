import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import { test } from "node:test";
import type { UserRole } from "@prisma/client";
import {
  createOAuthRouter,
  type OAuthFlow,
  type OAuthProvider,
  type OAuthProviderClient,
  type OAuthProviderClients,
  type OAuthStore,
} from "../routes/oauth.js";
import { createClientSelfServiceRouter, type ClientProfile, type ClientSelfServiceStore } from "../routes/auth.js";
import { config } from "../config.js";
import { errorHandler } from "./http.js";

type TestUser = ClientProfile & { passwordHash: string | null };
type StoredState = {
  bindingHash: string;
  provider: OAuthProvider;
  flow: OAuthFlow;
  nonce: string | null;
  codeVerifier: string | null;
  expiresAt: Date;
};

class MemoryOAuthStore implements OAuthStore, ClientSelfServiceStore {
  readonly states = new Map<string, StoredState>();
  readonly users = new Map<string, TestUser>();
  readonly socialAccounts = new Map<string, string>();
  createCount = 0;

  async createState(input: {
    stateHash: string;
    bindingHash: string;
    provider: OAuthProvider;
    flow: OAuthFlow;
    nonce: string | null;
    codeVerifier: string | null;
    expiresAt: Date;
  }) {
    this.states.set(input.stateHash, input);
  }

  async consumeState(input: { stateHash: string; bindingHash: string; provider: OAuthProvider; now: Date }) {
    const stored = this.states.get(input.stateHash);
    if (!stored
      || stored.bindingHash !== input.bindingHash
      || stored.provider !== input.provider
      || stored.expiresAt <= input.now) return null;
    this.states.delete(input.stateHash);
    return {
      provider: stored.provider,
      flow: stored.flow,
      nonce: stored.nonce,
      codeVerifier: stored.codeVerifier,
    };
  }

  async findSocialAccount(provider: OAuthProvider, providerAccountId: string) {
    const id = this.socialAccounts.get(`${provider}:${providerAccountId}`);
    if (!id) return null;
    const { passwordHash: _passwordHash, ...user } = this.users.get(id)!;
    return user;
  }

  async findUserByEmail(email: string) {
    return Array.from(this.users.values()).some((user) => user.email.toLowerCase() === email.toLowerCase());
  }

  async createClientWithSocial(input: {
    provider: OAuthProvider;
    providerAccountId: string;
    email: string;
    username: string;
  }) {
    this.createCount += 1;
    const user: TestUser = {
      id: `client-${this.createCount}`,
      username: input.username,
      email: input.email,
      role: "client",
      createdAt: new Date("2026-12-13T10:00:00.000Z"),
      updatedAt: new Date("2026-12-13T10:00:00.000Z"),
      passwordHash: null,
    };
    this.users.set(user.id, user);
    this.socialAccounts.set(`${input.provider}:${input.providerAccountId}`, user.id);
    const { passwordHash: _passwordHash, ...publicUser } = user;
    return publicUser;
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

  async updatePasswordHash(userId: string, expectedPasswordHash: string | null, newPasswordHash: string) {
    const user = this.users.get(userId);
    if (!user || user.passwordHash !== expectedPasswordHash) return false;
    user.passwordHash = newPasswordHash;
    return true;
  }

  addUser(id: string, role: UserRole, email: string, social?: { provider: OAuthProvider; id: string }) {
    const now = new Date("2026-12-13T10:00:00.000Z");
    this.users.set(id, {
      id,
      username: id,
      email,
      role,
      createdAt: now,
      updatedAt: now,
      passwordHash: null,
    });
    if (social) this.socialAccounts.set(`${social.provider}:${social.id}`, id);
  }
}

async function createFixture(withoutProviders = false) {
  const store = new MemoryOAuthStore();
  let exchangeFails = false;
  let identity: { providerAccountId: string; email: string | null; displayName?: string } = {
    providerAccountId: "google-account-42",
    email: "CLIENT@example.test",
    displayName: "Client Social",
  };
  const provider: OAuthProviderClient = {
    callbackUrl: "https://api.example.test/api/auth/google/callback",
    authorizationUrl: ({ state, nonce, codeChallenge }) => {
      const url = new URL("https://provider.example.test/authorize");
      url.search = new URLSearchParams({ state, nonce, challenge: codeChallenge ?? "" }).toString();
      return url.toString();
    },
    exchangeCode: async (code, codeVerifier, nonce) => {
      assert.equal(code, "authorization-code");
      if (nonce !== null) assert.equal(typeof nonce, "string");
      if (codeVerifier !== null) assert.equal(typeof codeVerifier, "string");
      if (exchangeFails) throw new Error("sensitive provider message");
      return identity;
    },
  };
  const app = express();
  app.use(cookieParser());
  const providerClients: OAuthProviderClients = withoutProviders ? {} : { google: provider, facebook: provider };
  app.use("/api/auth", createOAuthRouter(store, providerClients));
  app.use("/api/auth", createClientSelfServiceRouter(store));
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    store,
    setIdentity(value: typeof identity) {
      identity = value;
    },
    setExchangeFails(value: boolean) {
      exchangeFails = value;
    },
    url: `http://127.0.0.1:${address.port}/api/auth`,
    server,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function begin(fixture: Awaited<ReturnType<typeof createFixture>>, flow: string, provider = "google") {
  const response = await fetch(`${fixture.url}/${provider}?flow=${encodeURIComponent(flow)}`, { redirect: "manual" });
  const location = response.headers.get("location");
  return {
    response,
    location,
    state: location ? new URL(location).searchParams.get("state") : null,
    binding: /zen_oauth_[a-z]+=([^;,]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? null,
  };
}

async function callback(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  state: string,
  binding: string,
  provider = "google",
  query = "code=authorization-code",
) {
  return fetch(`${fixture.url}/${provider}/callback?${query}&state=${encodeURIComponent(state)}`, {
    headers: { cookie: `zen_oauth_${provider}=${binding}` },
    redirect: "manual",
  });
}

test("OAuth initiation validates flow and binds a one-time state to the browser cookie", async () => {
  const fixture = await createFixture();
  try {
    const invalid = await begin(fixture, "admin");
    assert.equal(invalid.response.status, 400);
    assert.equal(invalid.location, null);
    assert.equal(fixture.store.states.size, 0);

    const started = await begin(fixture, "register");
    assert.equal(started.response.status, 302);
    assert.ok(started.state);
    assert.ok(started.binding);
    assert.equal(fixture.store.states.get(hash(started.state!))?.flow, "register");
    assert.notEqual(started.state, started.binding);

    const wrongBinding = await callback(fixture, started.state!, "another-browser");
    assert.equal(new URL(wrongBinding.headers.get("location")!).searchParams.get("oauth_error"), "invalid_state");
    assert.equal(fixture.store.states.size, 1);
  } finally {
    await fixture.close();
  }
});

test("missing provider configuration returns a generic frontend error before leaving the backend", async () => {
  const fixture = await createFixture(true);
  try {
    const response = await begin(fixture, "login");
    const redirect = new URL(response.location!);
    assert.equal(redirect.pathname, "/login");
    assert.equal(redirect.searchParams.get("oauth_error"), "provider_error");
    assert.equal(fixture.store.states.size, 0);
  } finally {
    await fixture.close();
  }
});

test("login only opens an already linked client account and never creates one", async () => {
  const fixture = await createFixture();
  try {
    const missing = await begin(fixture, "login");
    const missingCallback = await callback(fixture, missing.state!, missing.binding!);
    assert.equal(new URL(missingCallback.headers.get("location")!).searchParams.get("oauth_error"), "account_not_found");
    assert.equal(fixture.store.createCount, 0);

    fixture.store.addUser("existing-client", "client", "client@example.test", {
      provider: "google",
      id: "google-account-42",
    });
    const linked = await begin(fixture, "login");
    const success = await callback(fixture, linked.state!, linked.binding!);
    assert.equal(success.headers.get("location"), `${config.frontendUrl}/auth/callback`);
    const cookieHeader = success.headers.get("set-cookie") ?? "";
    assert.match(cookieHeader, new RegExp(`${config.cookieName}=[^;]+`));
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /SameSite=Lax/i);
    assert.match(cookieHeader, /Path=\//i);
    assert.equal(fixture.store.createCount, 0);

    fixture.setIdentity({ providerAccountId: "google-account-42", email: null });
    const noEmailLogin = await begin(fixture, "login");
    const linkedWithoutEmail = await callback(fixture, noEmailLogin.state!, noEmailLogin.binding!);
    assert.equal(linkedWithoutEmail.headers.get("location"), `${config.frontendUrl}/auth/callback`);
    assert.equal(fixture.store.createCount, 0);
  } finally {
    await fixture.close();
  }
});

test("register creates a client, reuses an existing social identity, and exposes only the public profile", async () => {
  const fixture = await createFixture();
  try {
    const started = await begin(fixture, "register");
    const success = await callback(fixture, started.state!, started.binding!);
    assert.equal(success.headers.get("location"), `${config.frontendUrl}/auth/callback`);
    assert.equal(fixture.store.createCount, 1);
    assert.equal(fixture.store.users.get("client-1")?.role, "client");
    assert.equal(fixture.store.users.get("client-1")?.email, "client@example.test");
    const cookie = new RegExp(`${config.cookieName}=([^;,]+)`).exec(success.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(cookie);

    const me = await fetch(`${fixture.url}/me`, { headers: { cookie: `${config.cookieName}=${cookie}` } });
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), {
      user: {
        id: "client-1",
        username: fixture.store.users.get("client-1")?.username,
        email: "client@example.test",
        role: "client",
        createdAt: "2026-12-13T10:00:00.000Z",
        updatedAt: "2026-12-13T10:00:00.000Z",
      },
    });

    const again = await begin(fixture, "register");
    const existing = await callback(fixture, again.state!, again.binding!);
    assert.equal(existing.headers.get("location"), `${config.frontendUrl}/auth/callback`);
    assert.equal(fixture.store.createCount, 1);
  } finally {
    await fixture.close();
  }
});

test("Facebook callback creates a separate provider identity", async () => {
  const fixture = await createFixture();
  try {
    fixture.setIdentity({ providerAccountId: "facebook-account-7", email: "facebook@example.test", displayName: "Facebook Client" });
    const started = await begin(fixture, "register", "facebook");
    const success = await callback(fixture, started.state!, started.binding!, "facebook");
    assert.equal(success.headers.get("location"), `${config.frontendUrl}/auth/callback`);
    assert.equal(fixture.store.createCount, 1);
    assert.equal(fixture.store.socialAccounts.has("facebook:facebook-account-7"), true);
  } finally {
    await fixture.close();
  }
});

test("register refuses email conflicts and identities without a verified usable email", async () => {
  const fixture = await createFixture();
  try {
    fixture.store.addUser("password-account", "client", "client@example.test");
    const conflict = await begin(fixture, "register");
    const conflictResponse = await callback(fixture, conflict.state!, conflict.binding!);
    assert.equal(new URL(conflictResponse.headers.get("location")!).searchParams.get("oauth_error"), "account_conflict");
    assert.equal(fixture.store.socialAccounts.has("google:google-account-42"), false);
    assert.equal(fixture.store.createCount, 0);

    fixture.setIdentity({ providerAccountId: "no-email", email: null });
    const unavailable = await begin(fixture, "register");
    const unavailableResponse = await callback(fixture, unavailable.state!, unavailable.binding!);
    assert.equal(new URL(unavailableResponse.headers.get("location")!).searchParams.get("oauth_error"), "email_unavailable");
    assert.equal(fixture.store.createCount, 0);
  } finally {
    await fixture.close();
  }
});

test("OAuth never authenticates a linked supervisor and provider errors return fixed codes only", async () => {
  const fixture = await createFixture();
  try {
    fixture.store.addUser("supervisor", "supervisor", "supervisor@example.test", {
      provider: "google",
      id: "google-account-42",
    });
    const supervisorFlow = await begin(fixture, "register");
    const supervisorResponse = await callback(fixture, supervisorFlow.state!, supervisorFlow.binding!);
    assert.equal(new URL(supervisorResponse.headers.get("location")!).searchParams.get("oauth_error"), "account_conflict");
    assert.equal(supervisorResponse.headers.get("set-cookie")?.includes(`${config.cookieName}=`) ?? false, false);

    const cancelled = await begin(fixture, "login");
    const cancelledResponse = await callback(
      fixture,
      cancelled.state!,
      cancelled.binding!,
      "google",
      "error=access_denied&error_description=do-not-reflect-this",
    );
    assert.equal(new URL(cancelledResponse.headers.get("location")!).searchParams.get("oauth_error"), "cancelled");
    assert.equal(cancelledResponse.headers.get("location")?.includes("do-not-reflect-this"), false);

    fixture.setExchangeFails(true);
    const failed = await begin(fixture, "login");
    const failedResponse = await callback(fixture, failed.state!, failed.binding!);
    const failedLocation = failedResponse.headers.get("location")!;
    assert.equal(new URL(failedLocation).searchParams.get("oauth_error"), "provider_error");
    assert.equal(failedLocation.includes("sensitive"), false);
  } finally {
    await fixture.close();
  }
});

test("expired and reused OAuth states are rejected", async () => {
  const fixture = await createFixture();
  try {
    const expired = await begin(fixture, "login");
    const state = fixture.store.states.get(hash(expired.state!))!;
    state.expiresAt = new Date(Date.now() - 1);
    const expiredResponse = await callback(fixture, expired.state!, expired.binding!);
    assert.equal(new URL(expiredResponse.headers.get("location")!).searchParams.get("oauth_error"), "invalid_state");

    const started = await begin(fixture, "login");
    const first = await callback(fixture, started.state!, started.binding!);
    assert.equal(new URL(first.headers.get("location")!).searchParams.get("oauth_error"), "account_not_found");
    const replay = await callback(fixture, started.state!, started.binding!);
    assert.equal(new URL(replay.headers.get("location")!).searchParams.get("oauth_error"), "invalid_state");
  } finally {
    await fixture.close();
  }
});
