import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import { test } from "node:test";
import type { UserRole } from "@prisma/client";
import { articleInput } from "../routes/articles.js";
import { categoryInput } from "../routes/categories.js";
import {
  createStorefrontSettingsRouter,
  type StorefrontSettings,
  type StorefrontSettingsStore,
} from "../routes/storefront.js";
import { createAccessToken } from "../middleware/auth.js";
import { config } from "../config.js";
import { errorHandler } from "./http.js";

const initialSettings: StorefrontSettings = {
  siteName: "Ouou Accessoires",
  tagline: "Les détails qui font votre style.",
  aboutTitle: "Ouou Accessoires",
  aboutDescription: "Des accessoires choisis avec soin pour ajouter une touche personnelle à votre style, chaque jour.",
  contactPhone: "+216 20 000 801",
  contactAddress: "Bizerte, Tunisie",
  whatsappUrl: "https://wa.me/21620000801",
  facebookUrl: "https://www.facebook.com/profile.php?id=61592019022753",
  instagramUrl: null,
  mapQuery: "Bizerte, Tunisie",
  updatedAt: new Date("2026-12-13T12:00:00.000Z"),
};

const validPayload = {
  siteName: "Ouou Boutique",
  tagline: "Des pièces choisies pour votre style.",
  aboutTitle: "Notre boutique",
  aboutDescription: "Une sélection variée, pensée pour chaque jour.",
  contactPhone: "+216 20 000 801",
  contactAddress: "Bizerte, Tunisie",
  whatsappUrl: "https://wa.me/21620000801",
  facebookUrl: "https://www.facebook.com/profile.php?id=61592019022753",
  instagramUrl: null,
  mapQuery: "Bizerte, Tunisie",
};

class MemoryStore implements StorefrontSettingsStore {
  settings = { ...initialSettings };
  updateCount = 0;

  async find() {
    return { ...this.settings };
  }

  async update(data: Parameters<StorefrontSettingsStore["update"]>[0]) {
    this.updateCount += 1;
    this.settings = {
      ...this.settings,
      ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
      updatedAt: new Date("2026-12-13T13:00:00.000Z"),
    };
    return { ...this.settings };
  }
}

async function createFixture() {
  const store = new MemoryStore();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/storefront", createStorefrontSettingsRouter(store));
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return {
    store,
    url: `http://127.0.0.1:${address.port}/api/storefront`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function cookieFor(role: UserRole) {
  return `${config.cookieName}=${await createAccessToken(`settings-${role}`, role)}`;
}

test("public settings are readable without a session and expose only initial editorial fields", async () => {
  const fixture = await createFixture();
  try {
    const response = await fetch(`${fixture.url}/settings`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await response.json() as { settings: Record<string, unknown> };
    assert.deepEqual(payload.settings, {
      ...initialSettings,
      updatedAt: initialSettings.updatedAt.toISOString(),
    });
    assert.deepEqual(Object.keys(payload.settings).sort(), [
      "aboutDescription",
      "aboutTitle",
      "contactAddress",
      "contactPhone",
      "facebookUrl",
      "instagramUrl",
      "mapQuery",
      "siteName",
      "tagline",
      "updatedAt",
      "whatsappUrl",
    ]);
  } finally {
    await fixture.close();
  }
});

test("only supervisors can read admin settings or persist updates", async () => {
  const fixture = await createFixture();
  const adminUrl = `${fixture.url}/settings/admin`;
  const writeUrl = `${fixture.url}/settings`;
  const headers = { "content-type": "application/json" };
  const sendUpdate = async (role?: UserRole) => fetch(writeUrl, {
    method: "PATCH",
    headers: role ? { ...headers, cookie: await cookieFor(role) } : headers,
    body: JSON.stringify(validPayload),
  });

  try {
    assert.equal((await fetch(adminUrl)).status, 401);
    assert.equal((await fetch(adminUrl, { headers: { cookie: await cookieFor("client") } })).status, 403);
    assert.equal((await fetch(adminUrl, { headers: { cookie: await cookieFor("agent") } })).status, 403);

    assert.equal((await sendUpdate()).status, 401);
    assert.equal((await sendUpdate("client")).status, 403);
    assert.equal((await sendUpdate("agent")).status, 403);
    assert.equal(fixture.store.updateCount, 0);

    const adminRead = await fetch(adminUrl, { headers: { cookie: await cookieFor("supervisor") } });
    assert.equal(adminRead.status, 200);
    assert.equal(adminRead.headers.get("cache-control"), "no-store");

    const response = await sendUpdate("supervisor");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const saved = await response.json() as { settings: Record<string, unknown> };
    assert.equal(saved.settings.siteName, "Ouou Boutique");
    assert.equal(saved.settings.updatedAt, "2026-12-13T13:00:00.000Z");
    assert.equal(fixture.store.updateCount, 1);

    const reread = await fetch(`${fixture.url}/settings`);
    const publicSettings = await reread.json() as { settings: Record<string, unknown> };
    assert.equal(publicSettings.settings.siteName, "Ouou Boutique");
    assert.equal(publicSettings.settings.aboutDescription, validPayload.aboutDescription);
  } finally {
    await fixture.close();
  }
});

test("settings updates reject unknown keys, invalid text, lengths, and non-HTTPS or malformed links", async () => {
  const fixture = await createFixture();
  const invalidPayloads = [
    { ...validPayload, role: "supervisor" },
    { ...validPayload, siteName: "   " },
    { ...validPayload, tagline: "x".repeat(161) },
    { ...validPayload, aboutDescription: "x".repeat(1001) },
    { ...validPayload, aboutTitle: "<b>À propos</b>" },
    { ...validPayload, facebookUrl: "http://facebook.com/example" },
    { ...validPayload, instagramUrl: "https://instagram.com/" + "x".repeat(500) },
    { ...validPayload, whatsappUrl: "https://chat.whatsapp.com/invite" },
    { ...validPayload, whatsappUrl: "https://wa.me/not-a-phone" },
  ];

  try {
    for (const payload of invalidPayloads) {
      const response = await fetch(`${fixture.url}/settings`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: await cookieFor("supervisor"),
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 400);
    }
    assert.equal(fixture.store.updateCount, 0);
  } finally {
    await fixture.close();
  }
});

test("category and product validation remain generic for clothing categories", () => {
  assert.deepEqual(categoryInput.parse({ nom: "Vêtements" }), { nom: "Vêtements" });
  assert.deepEqual(categoryInput.parse({ nom: "Robes" }), { nom: "Robes" });
  const article = articleInput.parse({
    id: "robe-ete",
    nom: "Robe d’été",
    image: "",
    description: "Une robe légère.",
    prix: 80,
    stock: 5,
    categorie: "Robes",
  });
  assert.equal(article.categorie, "Robes");
});
