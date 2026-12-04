import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { Prisma, type ClientReviewSource } from "@prisma/client";
import { z } from "zod";
import { HttpError, asyncHandler, routeParam } from "../lib/http.js";
import { ClientReviewMediaStorage, MAX_CLIENT_REVIEW_IMAGE_BYTES } from "../lib/client-review-media.js";
import { prisma } from "../lib/prisma.js";
import { config } from "../config.js";
import { authenticate, requireRoles } from "../middleware/auth.js";

export type ClientReviewRecord = {
  id: string;
  source: ClientReviewSource;
  imageKey: string;
  altText: string;
  isPublished: boolean;
  consentConfirmedAt: Date | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
};

type ReviewData = Omit<ClientReviewRecord, "id" | "createdAt" | "updatedAt">;
type ReviewChanges = Partial<ReviewData>;

export type ClientReviewRepository = {
  list(publishedOnly: boolean): Promise<ClientReviewRecord[]>;
  get(id: string): Promise<ClientReviewRecord | null>;
  create(data: ReviewData): Promise<ClientReviewRecord>;
  update(id: string, data: ReviewChanges): Promise<ClientReviewRecord>;
  delete(id: string): Promise<ClientReviewRecord>;
};

type ReviewMedia = Pick<ClientReviewMediaStorage, "imageUrl" | "assertPublicUrlConfigured" | "save" | "remove" | "quarantine" | "restore" | "purge">;

const repository: ClientReviewRepository = {
  list: (publishedOnly) => prisma.clientReview.findMany({
    where: publishedOnly ? { isPublished: true } : {},
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  }),
  get: (id) => prisma.clientReview.findUnique({ where: { id } }),
  create: (data) => prisma.clientReview.create({ data }),
  update: (id, data) => prisma.clientReview.update({ where: { id }, data }),
  delete: (id) => prisma.clientReview.delete({ where: { id } }),
};

const media = new ClientReviewMediaStorage(config.clientReviewsStorageDir, config.publicMediaBaseUrl);
const sourceSchema = z.enum(["facebook", "whatsapp"]);
const multipartBoolean = z.union([
  z.boolean(),
  z.literal("true"),
  z.literal("false"),
]).transform((value) => value === true || value === "true");
const sortOrderSchema = z.union([
  z.number(),
  z.string().regex(/^-?\d+$/).transform(Number),
]).pipe(z.number().int().min(-100_000).max(100_000));

const metadataFields = {
  source: sourceSchema,
  altText: z.string().trim().min(1).max(240),
  sortOrder: sortOrderSchema,
  isPublished: multipartBoolean,
  consentConfirmed: multipartBoolean,
};
export const clientReviewCreateInput = z.object({
  source: sourceSchema,
  altText: metadataFields.altText,
  sortOrder: sortOrderSchema.optional(),
  isPublished: multipartBoolean.optional(),
  consentConfirmed: multipartBoolean.optional(),
}).strict();
export const clientReviewPatchInput = z.object(metadataFields).partial().strict();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CLIENT_REVIEW_IMAGE_BYTES, files: 1, fields: 8, parts: 9, fieldSize: 1024 },
});

function parseMultipart(req: Request, res: Response, next: NextFunction) {
  upload.single("image")(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      next(new HttpError(status, status === 413 ? "L’image ne doit pas dépasser 5 Mo." : "Le formulaire d’image est invalide."));
      return;
    }
    if (error) {
      next(error);
      return;
    }
    next();
  });
}

function requireMultipart(req: Request, res: Response, next: NextFunction) {
  if (!req.is("multipart/form-data")) {
    next(new HttpError(400, "Un formulaire multipart/form-data est requis."));
    return;
  }
  parseMultipart(req, res, next);
}

function parseOptionalMultipart(req: Request, res: Response, next: NextFunction) {
  if (req.is("multipart/form-data")) {
    parseMultipart(req, res, next);
    return;
  }
  if (req.is("application/json")) {
    next();
    return;
  }
  next(new HttpError(400, "Utilisez un formulaire multipart/form-data ou JSON."));
}

function isPrismaError(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

function publicReview(review: ClientReviewRecord, imageMedia: ReviewMedia) {
  return {
    id: review.id,
    source: review.source,
    imageUrl: imageMedia.imageUrl(review.imageKey),
    altText: review.altText,
  };
}

function adminReview(review: ClientReviewRecord, imageMedia: ReviewMedia) {
  return {
    ...publicReview(review, imageMedia),
    isPublished: review.isPublished,
    consentConfirmedAt: review.consentConfirmedAt,
    sortOrder: review.sortOrder,
    createdAt: review.createdAt,
  };
}

function validatePublication(isPublished: boolean, consentConfirmedAt: Date | null): void {
  if (isPublished && !consentConfirmedAt) {
    throw new HttpError(400, "Confirmez l’autorisation du client avant de publier cet avis.");
  }
}

function logCleanupFailure(action: string, error: unknown): void {
  console.error(`Échec du nettoyage d’image d’avis client (${action}).`, error);
}

async function removeNewImageAfterFailure(imageMedia: ReviewMedia, imageKey: string): Promise<void> {
  try {
    await imageMedia.remove(imageKey);
  } catch (error) {
    logCleanupFailure("suppression de la nouvelle image après échec", error);
  }
}

export function createClientReviewRouter(
  options: { repository?: ClientReviewRepository; media?: ReviewMedia } = {},
) {
  const router = Router();
  const reviews = options.repository ?? repository;
  const imageMedia = options.media ?? media;

  router.get("/", asyncHandler(async (_req, res) => {
    const published = await reviews.list(true);
    res.json({ reviews: published.map((review) => publicReview(review, imageMedia)) });
  }));

  router.use(authenticate, requireRoles("supervisor"));

  router.get("/admin", asyncHandler(async (_req, res) => {
    const allReviews = await reviews.list(false);
    res.json({ reviews: allReviews.map((review) => adminReview(review, imageMedia)) });
  }));

  router.post("/", requireMultipart, asyncHandler(async (req, res) => {
    const input = clientReviewCreateInput.parse(req.body ?? {});
    if (!req.file) throw new HttpError(400, "L’image de l’avis est requise.");
    const isPublished = input.isPublished ?? false;
    const consentConfirmedAt = input.consentConfirmed ? new Date() : null;
    validatePublication(isPublished, consentConfirmedAt);

    imageMedia.assertPublicUrlConfigured();
    const imageKey = await imageMedia.save(req.file.buffer);
    let review: ClientReviewRecord;
    try {
      review = await reviews.create({
        source: input.source,
        imageKey,
        altText: input.altText,
        isPublished,
        consentConfirmedAt,
        sortOrder: input.sortOrder ?? 0,
      });
    } catch (error) {
      await removeNewImageAfterFailure(imageMedia, imageKey);
      if (isPrismaError(error, "P2002")) throw new HttpError(409, "Cette image est déjà associée à un avis.");
      throw error;
    }
    res.status(201).json({ review: adminReview(review, imageMedia) });
  }));

  router.patch("/:id", parseOptionalMultipart, asyncHandler(async (req, res) => {
    const id = routeParam(req.params.id, "id");
    const existing = await reviews.get(id);
    if (!existing) throw new HttpError(404, "Avis client introuvable.");

    const previousImageKey = existing.imageKey;
    const input = clientReviewPatchInput.parse(req.body ?? {});
    if (Object.keys(input).length === 0 && !req.file) throw new HttpError(400, "Aucune donnée à modifier.");
    const isPublished = input.isPublished ?? existing.isPublished;
    const consentConfirmedAt = input.consentConfirmed === true
      ? existing.consentConfirmedAt ?? new Date()
      : input.consentConfirmed === false
        ? null
        : existing.consentConfirmedAt;
    validatePublication(isPublished, consentConfirmedAt);

    if (req.file) imageMedia.assertPublicUrlConfigured();
    const newImageKey = req.file ? await imageMedia.save(req.file.buffer) : undefined;
    let updated: ClientReviewRecord;
    try {
      updated = await reviews.update(id, {
        ...(input.source !== undefined ? { source: input.source } : {}),
        ...(input.altText !== undefined ? { altText: input.altText } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        isPublished,
        consentConfirmedAt,
        ...(newImageKey ? { imageKey: newImageKey } : {}),
      });
    } catch (error) {
      if (newImageKey) await removeNewImageAfterFailure(imageMedia, newImageKey);
      if (isPrismaError(error, "P2025")) throw new HttpError(404, "Avis client introuvable.");
      throw error;
    }

    if (newImageKey) {
      try {
        const oldImage = await imageMedia.quarantine(previousImageKey);
        if (oldImage) await imageMedia.purge(oldImage);
      } catch (error) {
        logCleanupFailure("remplacement d’image", error);
        throw new HttpError(500, "L’avis a été modifié, mais l’ancienne image n’a pas pu être nettoyée.");
      }
    }
    res.json({ review: adminReview(updated, imageMedia) });
  }));

  router.delete("/:id", asyncHandler(async (req, res) => {
    const id = routeParam(req.params.id, "id");
    const existing = await reviews.get(id);
    if (!existing) throw new HttpError(404, "Avis client introuvable.");

    const quarantinedImage = await imageMedia.quarantine(existing.imageKey);
    try {
      await reviews.delete(id);
    } catch (error) {
      if (quarantinedImage) {
        try {
          await imageMedia.restore(quarantinedImage);
        } catch (restoreError) {
          logCleanupFailure("restauration après échec de suppression", restoreError);
        }
      }
      if (isPrismaError(error, "P2025")) throw new HttpError(404, "Avis client introuvable.");
      throw error;
    }

    if (quarantinedImage) {
      try {
        await imageMedia.purge(quarantinedImage);
      } catch (error) {
        logCleanupFailure("suppression définitive après suppression DB", error);
        throw new HttpError(500, "L’avis a été supprimé, mais le nettoyage de son image est en attente.");
      }
    }
    res.status(204).send();
  }));

  return router;
}

export default createClientReviewRouter();
