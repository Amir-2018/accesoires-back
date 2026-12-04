import dotenv from "dotenv";
import { resolve } from "node:path";

dotenv.config({ path: ["prisma/.env", ".env"] });

const required = ["DATABASE_URL", "JWT_SECRET"] as const;
for (const key of required) {
  
  if (!process.env[key]) throw new Error(`Variable d'environnement manquante: ${key}`);
}

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
  throw new Error(
    "Variable d'environnement invalide: DATABASE_URL. Utilisez une URL PostgreSQL valide.",
  );
}

const port = Number(process.env.PORT ?? 4000);
const configuredMediaBaseUrl = process.env.PUBLIC_MEDIA_BASE_URL?.trim().replace(/\/+$/, "");
if (configuredMediaBaseUrl) {
  const mediaUrl = new URL(configuredMediaBaseUrl);
  if (!["http:", "https:"].includes(mediaUrl.protocol)
    || mediaUrl.username
    || mediaUrl.password
    || mediaUrl.search
    || mediaUrl.hash
    || mediaUrl.pathname.replace(/\/+$/, "") !== "/media/client-reviews") {
    throw new Error("Variable d'environnement invalide: PUBLIC_MEDIA_BASE_URL doit être une URL HTTP(S) terminant par /media/client-reviews.");
  }
}

export const config = {
  port,
  frontendUrl: process.env.FRONTEND_URL ?? "http://localhost:3000",
  clientReviewsStorageDir: resolve(process.env.CLIENT_REVIEWS_STORAGE_DIR ?? "data/client-reviews"),
  publicMediaBaseUrl: configuredMediaBaseUrl ?? (process.env.NODE_ENV === "production" ? null : `http://localhost:${port}/media/client-reviews`),
  jwtSecret: new TextEncoder().encode(process.env.JWT_SECRET),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "1d",
  cookieName: process.env.COOKIE_NAME ?? "zen_token",
  isProduction: process.env.NODE_ENV === "production",
};
