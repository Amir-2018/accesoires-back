import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import cookieParser from "cookie-parser";
import express from "express";
import { test } from "node:test";
import { createAccessToken } from "../middleware/auth.js";
import { config } from "../config.js";
import { ClientReviewMediaStorage } from "./client-review-media.js";
import { errorHandler } from "./http.js";
import {
  createClientReviewRouter,
  type ClientReviewRecord,
  type ClientReviewRepository,
} from "../routes/client-reviews.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/7XcAAAAASUVORK5CYII=",
  "base64",
);
class MemoryReviews implements ClientReviewRepository {
  readonly records: ClientReviewRecord[];
  failNextUpdate = false;

  constructor(records: ClientReviewRecord[] = []) {
    this.records = records;
  }

  async list(publishedOnly: boolean) {
    return this.records
      .filter((review) => !publishedOnly || review.isPublished)
      .sort((left, right) => left.sortOrder - right.sortOrder
        || left.createdAt.getTime() - right.createdAt.getTime()
        || left.id.localeCompare(right.id));
  }

  async get(id: string) {
    return this.records.find((review) => review.id === id) ?? null;
  }

  async create(data: Parameters<ClientReviewRepository["create"]>[0]) {
    const now = new Date();
    const review: ClientReviewRecord = { ...data, id: randomUUID(), createdAt: now, updatedAt: now };
    this.records.push(review);
    return review;
  }

  async update(id: string, data: Parameters<ClientReviewRepository["update"]>[1]) {
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      throw new Error("simulated database failure");
    }
    const review = await this.get(id);
    if (!review) throw new Error("review not found");
    Object.assign(review, data, { updatedAt: new Date() });
    return review;
  }

  async delete(id: string) {
    const index = this.records.findIndex((review) => review.id === id);
    if (index < 0) throw new Error("review not found");
    return this.records.splice(index, 1)[0];
  }
}

function makeReview(overrides: Partial<ClientReviewRecord> = {}): ClientReviewRecord {
  return {
    id: randomUUID(),
    source: "facebook",
    imageKey: `${randomUUID()}.png`,
    altText: "Capture d’un avis client publié sur Facebook",
    isPublished: true,
    consentConfirmedAt: new Date("2026-01-01T00:00:00.000Z"),
    sortOrder: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

async function createFixture(records: ClientReviewRecord[] = []) {
  const directory = await mkdtemp(path.join(tmpdir(), "client-reviews-"));
  const repository = new MemoryReviews(records);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  const origin = `http://127.0.0.1:${address.port}`;
  const publicMediaBaseUrl = `${origin}/media/client-reviews`;
  const media = new ClientReviewMediaStorage(directory, publicMediaBaseUrl);
  app.use("/media/client-reviews", express.static(directory, {
    dotfiles: "deny",
    index: false,
    immutable: true,
    maxAge: "1y",
  }));
  app.use("/api/client-reviews", createClientReviewRouter({ repository, media }));
  app.use(errorHandler);
  return {
    directory,
    media,
    repository,
    server,
    url: `${origin}/api/client-reviews`,
    publicMediaBaseUrl,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function supervisorCookie(role: "client" | "supervisor" = "supervisor") {
  const token = await createAccessToken(`test-${role}`, role);
  return `${config.cookieName}=${token}`;
}

function form(fields: Record<string, string>, bytes: Buffer = png, mimeType = "image/png") {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  body.append("image", new Blob([Uint8Array.from(bytes)], { type: mimeType }), "upload.bin");
  return body;
}

test("public gallery excludes drafts, returns only public fields, and sorts deterministically", async () => {
  const earlierId = makeReview({ id: "review-a", sortOrder: 1 });
  const laterId = makeReview({ id: "review-b", sortOrder: 1 });
  const priorOrder = makeReview({ id: "review-c", sortOrder: 0 });
  const draft = makeReview({ id: "draft", isPublished: false, sortOrder: -1 });
  const fixture = await createFixture([laterId, draft, earlierId, priorOrder]);
  try {
    const response = await fetch(fixture.url);
    assert.equal(response.status, 200);
    const data = await response.json() as { reviews: Record<string, unknown>[] };
    assert.deepEqual(data.reviews.map((review) => review.id), ["review-c", "review-a", "review-b"]);
    assert.deepEqual(Object.keys(data.reviews[0]).sort(), ["altText", "id", "imageUrl", "source"]);
    assert.match(String(data.reviews[0].imageUrl), /^https?:\/\//);
  } finally {
    await fixture.close();
  }
});

test("admin route requires authentication and supervisor role", async () => {
  const fixture = await createFixture([makeReview({ id: "admin-review", isPublished: false })]);
  try {
    assert.deepEqual(await (await fetch(fixture.url)).json(), { reviews: [] });
    assert.equal((await fetch(`${fixture.url}/admin`)).status, 401);
    assert.equal((await fetch(`${fixture.url}/admin`, { headers: { cookie: await supervisorCookie("client") } })).status, 403);
    const response = await fetch(`${fixture.url}/admin`, { headers: { cookie: await supervisorCookie() } });
    assert.equal(response.status, 200);
    const data = await response.json() as { reviews: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(data.reviews[0]).sort(), [
      "altText",
      "consentConfirmedAt",
      "createdAt",
      "id",
      "imageUrl",
      "isPublished",
      "sortOrder",
      "source",
    ]);
  } finally {
    await fixture.close();
  }
});

test("upload validates metadata and file bytes, defaults to draft, and requires consent to publish", async () => {
  const fixture = await createFixture();
  const cookie = await supervisorCookie();
  try {
    const invalidSource = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "instagram", altText: "Capture" }),
    });
    assert.equal(invalidSource.status, 400);

    const invalidMetadata = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "facebook", altText: " ", sortOrder: "1.5" }),
    });
    assert.equal(invalidMetadata.status, 400);

    const spoofedImage = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "facebook", altText: "Capture" }, Buffer.from("MZ executable"), "image/png"),
    });
    assert.equal(spoofedImage.status, 400);

    const oversizedImage = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "facebook", altText: "Capture" }, Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"),
    });
    assert.equal(oversizedImage.status, 413);

    const unapprovedPublish = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "whatsapp", altText: "Capture d’un avis partagé sur WhatsApp", isPublished: "true" }),
    });
    assert.equal(unapprovedPublish.status, 400);

    const createdResponse = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({ source: "facebook", altText: "Capture d’un avis client publié sur Facebook" }, png, "text/plain"),
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json() as { review: ClientReviewRecord & { imageUrl: string } };
    assert.equal(created.review.isPublished, false);
    assert.equal(created.review.consentConfirmedAt, null);
    assert.match(created.review.imageUrl, /^https?:\/\//);
    const imageResponse = await fetch(created.review.imageUrl);
    assert.equal(imageResponse.status, 200);
    assert.match(imageResponse.headers.get("content-type") ?? "", /^image\/png/);

    const confirmedPublication = await fetch(fixture.url, {
      method: "POST",
      headers: { cookie },
      body: form({
        source: "facebook",
        altText: "Capture d’un avis client publié sur Facebook",
        isPublished: "true",
        consentConfirmed: "true",
      }),
    });
    assert.equal(confirmedPublication.status, 201);
    const approved = await confirmedPublication.json() as { review: { isPublished: boolean; consentConfirmedAt: string | null } };
    assert.equal(approved.review.isPublished, true);
    assert.ok(approved.review.consentConfirmedAt);
    assert.ok(Number.isFinite(Date.parse(approved.review.consentConfirmedAt)));
  } finally {
    await fixture.close();
  }
});

test("delete returns 404 for missing records and removes the stored image on success", async () => {
  const fixture = await createFixture();
  const imageKey = await fixture.media.save(png);
  const review = makeReview({ id: "review-to-delete", imageKey });
  fixture.repository.records.push(review);
  const cookie = await supervisorCookie();
  try {
    assert.equal((await fetch(`${fixture.url}/missing`, { method: "DELETE", headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${fixture.url}/missing`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ altText: "Description" }) })).status, 404);
    const response = await fetch(`${fixture.url}/${review.id}`, { method: "DELETE", headers: { cookie } });
    assert.equal(response.status, 204);
    assert.equal(await fixture.repository.get(review.id), null);
    await assert.rejects(access(path.join(fixture.directory, imageKey)));
  } finally {
    await fixture.close();
  }
});

test("patch replaces an image and updates metadata", async () => {
  const fixture = await createFixture();
  const imageKey = await fixture.media.save(png);
  const review = makeReview({ id: "review-to-patch", imageKey });
  fixture.repository.records.push(review);
  const cookie = await supervisorCookie();
  try {
    const response = await fetch(`${fixture.url}/${review.id}`, {
      method: "PATCH",
      headers: { cookie },
      body: form({ source: "whatsapp", altText: "Capture partagée sur WhatsApp", sortOrder: "4" }),
    });
    assert.equal(response.status, 200);
    const data = await response.json() as { review: ClientReviewRecord & { imageUrl: string } };
    assert.equal(data.review.source, "whatsapp");
    assert.equal(data.review.sortOrder, 4);
    assert.notEqual((await fixture.repository.get(review.id))?.imageKey, imageKey);
    await assert.rejects(access(path.join(fixture.directory, imageKey)));
    assert.equal((await fetch(data.review.imageUrl)).status, 200);
  } finally {
    await fixture.close();
  }
});

test("publishing an existing draft requires consent and records its timestamp server-side", async () => {
  const fixture = await createFixture([
    makeReview({ id: "draft-to-publish", isPublished: false, consentConfirmedAt: null }),
  ]);
  const cookie = await supervisorCookie();
  try {
    const denied = await fetch(`${fixture.url}/draft-to-publish`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ isPublished: true }),
    });
    assert.equal(denied.status, 400);

    const body = new FormData();
    body.append("isPublished", "true");
    body.append("consentConfirmed", "true");
    const published = await fetch(`${fixture.url}/draft-to-publish`, { method: "PATCH", headers: { cookie }, body });
    assert.equal(published.status, 200);
    const data = await published.json() as { review: { isPublished: boolean; consentConfirmedAt: string | null } };
    assert.equal(data.review.isPublished, true);
    assert.ok(data.review.consentConfirmedAt);
    assert.ok(Number.isFinite(Date.parse(data.review.consentConfirmedAt)));
  } finally {
    await fixture.close();
  }
});

test("failed replacement leaves the previous image and record intact", async () => {
  const fixture = await createFixture();
  const imageKey = await fixture.media.save(png);
  const review = makeReview({ id: "review-to-replace", imageKey });
  fixture.repository.records.push(review);
  fixture.repository.failNextUpdate = true;
  const cookie = await supervisorCookie();
  try {
    const response = await fetch(`${fixture.url}/${review.id}`, {
      method: "PATCH",
      headers: { cookie },
      body: form({ altText: "Nouvelle description" }),
    });
    assert.equal(response.status, 500);
    assert.equal((await fixture.repository.get(review.id))?.imageKey, imageKey);
    await access(path.join(fixture.directory, imageKey));
    const files = await readdir(fixture.directory);
    assert.deepEqual(files, [imageKey]);
  } finally {
    await fixture.close();
  }
});

test("stored images remain readable from a new storage instance using the same persistent directory", async () => {
  const fixture = await createFixture();
  try {
    const key = await fixture.media.save(png);
    const restartedStorage = new ClientReviewMediaStorage(fixture.directory, fixture.publicMediaBaseUrl);
    assert.equal(restartedStorage.imageUrl(key), fixture.media.imageUrl(key));
    await access(path.join(fixture.directory, key));
  } finally {
    await fixture.close();
  }
});
