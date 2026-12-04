import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { HttpError } from "./http.js";

const MIME_EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const;
const uuidPattern = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const mediaKeyPattern = new RegExp(`^${uuidPattern}\\.(?:jpg|png|webp)$`);
const trashKeyPattern = new RegExp(`^(${uuidPattern}\\.(?:jpg|png|webp))\\.(${uuidPattern})$`);

export const MAX_CLIENT_REVIEW_IMAGE_BYTES = 5 * 1024 * 1024;

function isAllowedMime(mime: string): mime is keyof typeof MIME_EXTENSIONS {
  return Object.prototype.hasOwnProperty.call(MIME_EXTENSIONS, mime);
}

export class ClientReviewMediaStorage {
  private readonly trashDirectory: string;

  constructor(
    private readonly directory: string,
    private readonly publicMediaBaseUrl: string | null,
  ) {
    this.trashDirectory = path.join(directory, ".trash");
  }

  imageUrl(key: string): string {
    this.assertMediaKey(key);
    return `${this.getPublicMediaBaseUrl()}/${key}`;
  }

  assertPublicUrlConfigured(): void {
    this.getPublicMediaBaseUrl();
  }

  async save(buffer: Buffer): Promise<string> {
    const detectedType = await fileTypeFromBuffer(buffer);
    if (!detectedType || !isAllowedMime(detectedType.mime)) {
      throw new HttpError(400, "Seules les images JPEG, PNG et WebP sont acceptées.");
    }
    const extension = MIME_EXTENSIONS[detectedType.mime];
    const key = `${randomUUID()}.${extension}`;
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.mediaPath(key), buffer, { flag: "wx", mode: 0o640 });
    return key;
  }

  async remove(key: string): Promise<void> {
    this.assertMediaKey(key);
    try {
      await unlink(this.mediaPath(key));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  async quarantine(key: string): Promise<string | null> {
    this.assertMediaKey(key);
    await mkdir(this.trashDirectory, { recursive: true });
    const trashKey = `${key}.${randomUUID()}`;
    try {
      await rename(this.mediaPath(key), this.trashPath(trashKey));
      return trashKey;
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  async restore(trashKey: string): Promise<void> {
    const key = this.mediaKeyFromTrashKey(trashKey);
    await mkdir(this.directory, { recursive: true });
    await rename(this.trashPath(trashKey), this.mediaPath(key));
  }

  async purge(trashKey: string): Promise<void> {
    this.mediaKeyFromTrashKey(trashKey);
    try {
      await unlink(this.trashPath(trashKey));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  private mediaPath(key: string): string {
    this.assertMediaKey(key);
    return path.join(this.directory, key);
  }

  private getPublicMediaBaseUrl(): string {
    if (!this.publicMediaBaseUrl) {
      throw new HttpError(503, "Le stockage public des images n’est pas configuré.");
    }
    return this.publicMediaBaseUrl;
  }

  private trashPath(trashKey: string): string {
    this.mediaKeyFromTrashKey(trashKey);
    return path.join(this.trashDirectory, trashKey);
  }

  private assertMediaKey(key: string): void {
    if (!mediaKeyPattern.test(key)) throw new HttpError(400, "Référence d’image invalide.");
  }

  private mediaKeyFromTrashKey(trashKey: string): string {
    const match = trashKeyPattern.exec(trashKey);
    if (!match) throw new HttpError(400, "Référence d’image temporaire invalide.");
    return match[1];
  }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
