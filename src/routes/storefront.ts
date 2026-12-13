import { Router, type Response } from "express";
import { z } from "zod";
import { asyncHandler, HttpError } from "../lib/http.js";
import { prisma } from "../lib/prisma.js";
import { authenticate, requireRoles } from "../middleware/auth.js";

const router = Router();
const singletonId = "global";

const publicSettings = {
  siteName: true,
  tagline: true,
  aboutTitle: true,
  aboutDescription: true,
  contactPhone: true,
  contactAddress: true,
  whatsappUrl: true,
  facebookUrl: true,
  instagramUrl: true,
  mapQuery: true,
  updatedAt: true,
} as const;

const plainText = (max: number) => z.string()
  .trim()
  .min(1)
  .max(max)
  .refine((value) => !/[<>]/.test(value), "Le texte ne doit pas contenir de balisage HTML.");

function isHttpsUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

const httpsUrl = z.string().trim().max(500).url()
  .refine(isHttpsUrl, "L’URL doit utiliser HTTPS.")
  .nullable()
  .optional();

const whatsappUrl = z.string().trim().max(500).url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === "wa.me"
      && !url.port
      && !url.username
      && !url.password
      && !url.hash
      && /^\/[1-9]\d{6,14}$/.test(url.pathname)
      && Array.from(url.searchParams.keys()).every((key) => key === "text");
  } catch {
    return false;
  }
}, "WhatsApp doit utiliser un lien HTTPS wa.me associé à un numéro valide.")
  .nullable()
  .optional();

export const storefrontSettingsPatchInput = z.object({
  siteName: plainText(120),
  tagline: plainText(160).nullable().optional(),
  aboutTitle: plainText(120),
  aboutDescription: plainText(1000),
  contactPhone: plainText(40).nullable().optional(),
  contactAddress: plainText(240).nullable().optional(),
  whatsappUrl,
  facebookUrl: httpsUrl,
  instagramUrl: httpsUrl,
  mapQuery: plainText(240).nullable().optional(),
}).strict();

export type StorefrontSettings = {
  siteName: string;
  tagline: string | null;
  aboutTitle: string;
  aboutDescription: string;
  contactPhone: string | null;
  contactAddress: string | null;
  whatsappUrl: string | null;
  facebookUrl: string | null;
  instagramUrl: string | null;
  mapQuery: string | null;
  updatedAt: Date;
};

export type StorefrontSettingsStore = {
  find(): Promise<StorefrontSettings | null>;
  update(data: z.infer<typeof storefrontSettingsPatchInput>): Promise<StorefrontSettings>;
};

const settingsStore: StorefrontSettingsStore = {
  find: () => prisma.storefrontSettings.findUnique({
    where: { id: singletonId },
    select: publicSettings,
  }),
  update: (data) => prisma.storefrontSettings.update({
    where: { id: singletonId },
    data,
    select: publicSettings,
  }),
};

async function loadSettings(store: StorefrontSettingsStore) {
  const settings = await store.find();
  if (!settings) throw new HttpError(500, "Les paramètres de la boutique ne sont pas initialisés.");
  return settings;
}

function preventCaching(res: Response) {
  res.set("Cache-Control", "no-store");
}

export function createStorefrontSettingsRouter(store: StorefrontSettingsStore = settingsStore) {
  const settingsRouter = Router();

  settingsRouter.get("/settings", asyncHandler(async (_req, res) => {
    preventCaching(res);
    res.json({ settings: await loadSettings(store) });
  }));

  settingsRouter.get("/settings/admin", authenticate, requireRoles("supervisor"), asyncHandler(async (_req, res) => {
    preventCaching(res);
    res.json({ settings: await loadSettings(store) });
  }));

  settingsRouter.patch("/settings", authenticate, requireRoles("supervisor"), asyncHandler(async (req, res) => {
    const input = storefrontSettingsPatchInput.parse(req.body);
    preventCaching(res);
    res.json({ settings: await store.update(input) });
  }));

  return settingsRouter;
}

export default createStorefrontSettingsRouter();
