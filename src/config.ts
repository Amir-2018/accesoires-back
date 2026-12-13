import dotenv from "dotenv";
import { resolve } from "node:path";

dotenv.config({ path: ["prisma/.env", ".env"] });

const required = ["DATABASE_URL", "JWT_SECRET"] as const;
for (const key of required) {
  if (!process.env[key]) throw new Error(`Variable d'environnement manquante: ${key}`);
}

function optionalPair(first: string, second: string) {
  const firstValue = process.env[first]?.trim();
  const secondValue = process.env[second]?.trim();
  if (Boolean(firstValue) !== Boolean(secondValue)) {
    throw new Error(`Variables d'environnement ${first} et ${second} doivent être configurées ensemble.`);
  }
  return firstValue && secondValue ? { firstValue, secondValue } : null;
}

function callbackUrl(key: string, path: string, enabled: boolean) {
  const value = process.env[key]?.trim();
  if (!enabled) {
    if (value) throw new Error(`Variable d'environnement ${key} configurée sans identifiants OAuth.`);
    return null;
  }
  if (!value) throw new Error(`Variable d'environnement manquante: ${key}`);
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)
    || (process.env.NODE_ENV === "production" && url.protocol !== "https:")
    || url.username
    || url.password
    || url.search
    || url.hash
    || url.pathname !== path) {
    throw new Error(`Variable d'environnement invalide: ${key}.`);
  }
  return url.toString().replace(/\/$/, "");
}

const googleCredentials = optionalPair("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET");
const facebookCredentials = optionalPair("FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET");
const googleCallbackUrl = callbackUrl("GOOGLE_CALLBACK_URL", "/api/auth/google/callback", Boolean(googleCredentials));
const facebookCallbackUrl = callbackUrl("FACEBOOK_CALLBACK_URL", "/api/auth/facebook/callback", Boolean(facebookCredentials));

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
  throw new Error(
    "Variable d'environnement invalide: DATABASE_URL. Utilisez une URL PostgreSQL valide.",
  );
}

const frontendUrl = process.env.FRONTEND_URL ?? "http://localhost:3000";
const frontendOrigin = new URL(frontendUrl);
if (!["http:", "https:"].includes(frontendOrigin.protocol)
  || (process.env.NODE_ENV === "production" && frontendOrigin.protocol !== "https:")
  || frontendOrigin.username
  || frontendOrigin.password
  || frontendOrigin.pathname !== "/"
  || frontendOrigin.search
  || frontendOrigin.hash) {
  throw new Error("Variable d'environnement invalide: FRONTEND_URL doit être une origine HTTP(S) sans chemin.");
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
  frontendUrl: frontendOrigin.origin,
  oauth: {
    google: googleCredentials && googleCallbackUrl ? {
      clientId: googleCredentials.firstValue,
      clientSecret: googleCredentials.secondValue,
      callbackUrl: googleCallbackUrl,
    } : null,
    facebook: facebookCredentials && facebookCallbackUrl ? {
      appId: facebookCredentials.firstValue,
      appSecret: facebookCredentials.secondValue,
      callbackUrl: facebookCallbackUrl,
    } : null,
  },
  clientReviewsStorageDir: resolve(process.env.CLIENT_REVIEWS_STORAGE_DIR ?? "data/client-reviews"),
  publicMediaBaseUrl: configuredMediaBaseUrl ?? (process.env.NODE_ENV === "production" ? null : `http://localhost:${port}/media/client-reviews`),
  jwtSecret: new TextEncoder().encode(process.env.JWT_SECRET),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "1d",
  cookieName: process.env.COOKIE_NAME ?? "zen_token",
  isProduction: process.env.NODE_ENV === "production",
};
