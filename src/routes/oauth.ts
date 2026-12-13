import { createHash, randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { Prisma, type UserRole } from "@prisma/client";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { config } from "../config.js";
import { asyncHandler } from "../lib/http.js";
import { prisma } from "../lib/prisma.js";
import { setSessionCookie } from "../lib/session-cookie.js";
import { createAccessToken } from "../middleware/auth.js";

export type OAuthProvider = "google" | "facebook";
export type OAuthFlow = "login" | "register";
export type OAuthIdentity = {
  providerAccountId: string;
  email: string | null;
  displayName?: string;
};
type OAuthDiagnosticCategory = "configuration_missing" | "state_invalid" | "code_exchange_rejected" | "claims_invalid";
class OAuthDiagnosticError extends Error {
  constructor(readonly category: OAuthDiagnosticCategory) {
    super(category);
  }
}
type OAuthTransaction = {
  provider: OAuthProvider;
  flow: OAuthFlow;
  nonce: string | null;
  codeVerifier: string | null;
};
type OAuthPublicUser = {
  id: string;
  username: string;
  email: string;
  role: UserRole;
  createdAt: Date;
  updatedAt: Date;
};

export type OAuthStore = {
  createState(input: {
    stateHash: string;
    bindingHash: string;
    provider: OAuthProvider;
    flow: OAuthFlow;
    nonce: string | null;
    codeVerifier: string | null;
    expiresAt: Date;
  }): Promise<void>;
  consumeState(input: {
    stateHash: string;
    bindingHash: string;
    provider: OAuthProvider;
    now: Date;
  }): Promise<OAuthTransaction | null>;
  findSocialAccount(provider: OAuthProvider, providerAccountId: string): Promise<OAuthPublicUser | null>;
  findUserByEmail(email: string): Promise<boolean>;
  createClientWithSocial(input: {
    provider: OAuthProvider;
    providerAccountId: string;
    email: string;
    username: string;
  }): Promise<OAuthPublicUser>;
};

export type OAuthProviderClient = {
  callbackUrl: string;
  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string | null;
  }): string;
  exchangeCode(code: string, codeVerifier: string | null, nonce: string | null): Promise<OAuthIdentity>;
};

export type OAuthProviderClients = Partial<Record<OAuthProvider, OAuthProviderClient>>;

const publicUser = {
  id: true,
  username: true,
  email: true,
  role: true,
  createdAt: true,
  updatedAt: true,
} as const;
const stateCookieMaxAge = 10 * 60 * 1000;
const flowSchema = z.enum(["login", "register"]);
const emailSchema = z.string().trim().email().max(160);
const googleJwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

function reportOAuthDiagnostic(provider: OAuthProvider, category: OAuthDiagnosticCategory) {
  console.warn(`[oauth] category=${category} provider=${provider}`);
}

const oauthStore: OAuthStore = {
  createState: async (input) => {
    await prisma.oAuthState.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await prisma.oAuthState.create({ data: input });
  },
  consumeState: async ({ stateHash, bindingHash, provider, now }) => {
    const state = await prisma.oAuthState.findUnique({ where: { stateHash } });
    if (!state || state.bindingHash !== bindingHash || state.provider !== provider || state.expiresAt <= now) return null;
    const consumed = await prisma.oAuthState.deleteMany({
      where: { id: state.id, bindingHash, provider, expiresAt: { gt: now } },
    });
    if (consumed.count !== 1) return null;
    return {
      provider: state.provider,
      flow: state.flow,
      nonce: state.nonce,
      codeVerifier: state.codeVerifier,
    };
  },
  findSocialAccount: async (provider, providerAccountId) => {
    const account = await prisma.socialAccount.findUnique({
      where: { provider_providerAccountId: { provider, providerAccountId } },
      select: { user: { select: publicUser } },
    });
    return account?.user ?? null;
  },
  findUserByEmail: async (email) => Boolean(await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  })),
  createClientWithSocial: (input) => prisma.user.create({
    data: {
      username: input.username,
      email: input.email,
      role: "client",
      passwordHash: null,
      socialAccounts: {
        create: { provider: input.provider, providerAccountId: input.providerAccountId },
      },
    },
    select: publicUser,
  }),
};

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return randomBytes(32).toString("base64url");
}

function cookieName(provider: OAuthProvider) {
  return `zen_oauth_${provider}`;
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: config.isProduction ? "none" as const : "lax" as const,
    path: "/api/auth",
    maxAge: stateCookieMaxAge,
  };
}

function clearBindingCookie(res: Response, provider: OAuthProvider) {
  const { maxAge: _maxAge, ...options } = cookieOptions();
  res.clearCookie(cookieName(provider), options);
}

function loginUrl(error?: string) {
  const url = new URL("/login", config.frontendUrl);
  if (error) url.searchParams.set("oauth_error", error);
  return url.toString();
}

function redirectError(res: Response, error: string) {
  res.redirect(302, loginUrl(error));
}

function callbackQuery(req: Request, key: string) {
  const value = req.query[key];
  return typeof value === "string" ? value : null;
}

function usernameFor(identity: OAuthIdentity, provider: OAuthProvider) {
  const source = identity.displayName?.trim() || identity.email?.split("@")[0] || "client";
  const base = source.toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "client";
  const suffix = hash(`${provider}:${identity.providerAccountId}`).slice(0, 10);
  return `${base}-${suffix}`;
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function exchangeGoogleCode(
  code: string,
  codeVerifier: string | null,
  nonce: string | null,
  credentials: NonNullable<typeof config.oauth.google>,
): Promise<OAuthIdentity> {
  if (!codeVerifier || !nonce) throw new OAuthDiagnosticError("state_invalid");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      redirect_uri: credentials.callbackUrl,
      grant_type: "authorization_code",
      code_verifier: codeVerifier,
    }),
  });
  if (!response.ok) throw new OAuthDiagnosticError("code_exchange_rejected");
  let tokenBody: { id_token?: unknown };
  try {
    tokenBody = await response.json() as { id_token?: unknown };
  } catch {
    throw new OAuthDiagnosticError("code_exchange_rejected");
  }
  if (typeof tokenBody.id_token !== "string") throw new OAuthDiagnosticError("code_exchange_rejected");
  let payload;
  try {
    ({ payload } = await jwtVerify(tokenBody.id_token, googleJwks, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: credentials.clientId,
    }));
  } catch {
    throw new OAuthDiagnosticError("claims_invalid");
  }
  if (payload.nonce !== nonce
    || typeof payload.sub !== "string"
    || typeof payload.exp !== "number"
    || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new OAuthDiagnosticError("claims_invalid");
  }
  const email = typeof payload.email === "string" && payload.email_verified === true
    ? emailSchema.safeParse(payload.email)
    : null;
  return {
    providerAccountId: payload.sub,
    email: email?.success ? email.data.toLowerCase() : null,
    ...(typeof payload.name === "string" ? { displayName: payload.name } : {}),
  };
}

async function facebookJson(url: URL, category: OAuthDiagnosticCategory) {
  let response: globalThis.Response;
  try {
    response = await fetch(url);
  } catch {
    throw new OAuthDiagnosticError(category);
  }
  if (!response.ok) throw new OAuthDiagnosticError(category);
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    throw new OAuthDiagnosticError(category);
  }
}

async function exchangeFacebookCode(
  code: string,
  credentials: NonNullable<typeof config.oauth.facebook>,
): Promise<OAuthIdentity> {
  const tokenUrl = new URL("https://graph.facebook.com/oauth/access_token");
  tokenUrl.search = new URLSearchParams({
    client_id: credentials.appId,
    client_secret: credentials.appSecret,
    redirect_uri: credentials.callbackUrl,
    code,
  }).toString();
  const tokenResponse = await facebookJson(tokenUrl, "code_exchange_rejected");
  if (typeof tokenResponse.access_token !== "string") throw new OAuthDiagnosticError("code_exchange_rejected");
  const appToken = `${credentials.appId}|${credentials.appSecret}`;
  const debugUrl = new URL("https://graph.facebook.com/debug_token");
  debugUrl.search = new URLSearchParams({
    input_token: tokenResponse.access_token,
    access_token: appToken,
  }).toString();
  const debugResponse = await facebookJson(debugUrl, "claims_invalid");
  const tokenData = (debugResponse.data ?? {}) as Record<string, unknown>;
  if (tokenData.is_valid !== true
    || tokenData.app_id !== credentials.appId
    || typeof tokenData.user_id !== "string"
    || typeof tokenData.expires_at !== "number"
    || tokenData.expires_at <= Math.floor(Date.now() / 1000)) {
    throw new OAuthDiagnosticError("claims_invalid");
  }

  const profileUrl = new URL("https://graph.facebook.com/me");
  profileUrl.search = new URLSearchParams({
    fields: "id,name,email",
    access_token: tokenResponse.access_token,
  }).toString();
  const profile = await facebookJson(profileUrl, "claims_invalid");
  if (profile.id !== tokenData.user_id || typeof profile.id !== "string") {
    throw new OAuthDiagnosticError("claims_invalid");
  }
  const email = typeof profile.email === "string" ? emailSchema.safeParse(profile.email) : null;
  return {
    providerAccountId: profile.id,
    email: email?.success ? email.data.toLowerCase() : null,
    ...(typeof profile.name === "string" ? { displayName: profile.name } : {}),
  };
}

function createConfiguredProviders(): OAuthProviderClients {
  const providers: OAuthProviderClients = {};
  if (config.oauth.google) {
    const credentials = config.oauth.google;
    providers.google = {
      callbackUrl: credentials.callbackUrl,
      authorizationUrl: ({ state, nonce, codeChallenge }) => {
        const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: credentials.clientId,
          redirect_uri: credentials.callbackUrl,
          scope: "openid email profile",
          state,
          nonce,
          code_challenge: codeChallenge ?? "",
          code_challenge_method: "S256",
        }).toString();
        return url.toString();
      },
      exchangeCode: (code, verifier, nonce) => exchangeGoogleCode(code, verifier, nonce, credentials),
    };
  }
  if (config.oauth.facebook) {
    const credentials = config.oauth.facebook;
    providers.facebook = {
      callbackUrl: credentials.callbackUrl,
      authorizationUrl: ({ state }) => {
        const url = new URL("https://www.facebook.com/dialog/oauth");
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: credentials.appId,
          redirect_uri: credentials.callbackUrl,
          scope: "email,public_profile",
          state,
        }).toString();
        return url.toString();
      },
      exchangeCode: (code) => exchangeFacebookCode(code, credentials),
    };
  }
  return providers;
}

const configuredProviders = createConfiguredProviders();

export function createOAuthRouter(
  store: OAuthStore = oauthStore,
  providers: OAuthProviderClients = configuredProviders,
) {
  const oauthRouter = Router();

  for (const provider of ["google", "facebook"] as const) {
    oauthRouter.get(`/${provider}`, asyncHandler(async (req, res) => {
      const flow = flowSchema.safeParse(req.query.flow);
      if (!flow.success) {
        res.status(400).json({ error: "Le paramètre flow doit valoir login ou register." });
        return;
      }
      const client = providers[provider];
      if (!client) {
        reportOAuthDiagnostic(provider, "configuration_missing");
        redirectError(res, "provider_error");
        return;
      }

      const state = randomToken();
      const binding = randomToken();
      const nonce = provider === "google" ? randomToken() : null;
      const codeVerifier = provider === "google" ? randomToken() : null;
      const codeChallenge = codeVerifier
        ? createHash("sha256").update(codeVerifier).digest("base64url")
        : null;
      await store.createState({
        stateHash: hash(state),
        bindingHash: hash(binding),
        provider,
        flow: flow.data,
        nonce,
        codeVerifier,
        expiresAt: new Date(Date.now() + stateCookieMaxAge),
      });
      res.cookie(cookieName(provider), binding, cookieOptions());
      res.redirect(302, client.authorizationUrl({ state, nonce: nonce ?? "", codeChallenge }));
    }));

    oauthRouter.get(`/${provider}/callback`, asyncHandler(async (req, res) => {
      const state = callbackQuery(req, "state");
      const binding = req.cookies?.[cookieName(provider)];
      const transaction = state && typeof binding === "string"
        ? await store.consumeState({ stateHash: hash(state), bindingHash: hash(binding), provider, now: new Date() })
        : null;
      clearBindingCookie(res, provider);
      if (!transaction) {
        reportOAuthDiagnostic(provider, "state_invalid");
        redirectError(res, "invalid_state");
        return;
      }
      if (transaction.provider !== provider) {
        reportOAuthDiagnostic(provider, "state_invalid");
        redirectError(res, "invalid_state");
        return;
      }

      const providerError = callbackQuery(req, "error");
      if (providerError) {
        if (providerError !== "access_denied") {
          reportOAuthDiagnostic(provider, "code_exchange_rejected");
        }
        redirectError(res, providerError === "access_denied" ? "cancelled" : "provider_error");
        return;
      }
      const code = callbackQuery(req, "code");
      const client = providers[provider];
      if (!client) {
        reportOAuthDiagnostic(provider, "configuration_missing");
        redirectError(res, "provider_error");
        return;
      }
      if (!code) {
        reportOAuthDiagnostic(provider, "code_exchange_rejected");
        redirectError(res, "provider_error");
        return;
      }

      let identity: OAuthIdentity;
      try {
        identity = await client.exchangeCode(code, transaction.codeVerifier, transaction.nonce);
      } catch (error) {
        reportOAuthDiagnostic(
          provider,
          error instanceof OAuthDiagnosticError ? error.category : "code_exchange_rejected",
        );
        redirectError(res, "provider_error");
        return;
      }

      if (!identity.providerAccountId) {
        reportOAuthDiagnostic(provider, "claims_invalid");
        redirectError(res, "provider_error");
        return;
      }

      const linkedUser = await store.findSocialAccount(provider, identity.providerAccountId);
      if (linkedUser) {
        if (linkedUser.role !== "client") {
          redirectError(res, "account_conflict");
          return;
        }
        const token = await createAccessToken(linkedUser.id, "client");
        setSessionCookie(res, token);
        res.redirect(302, new URL("/auth/callback", config.frontendUrl).toString());
        return;
      }
      if (transaction.flow === "login") {
        redirectError(res, "account_not_found");
        return;
      }
      const email = identity.email === null ? null : emailSchema.safeParse(identity.email);
      if (!email?.success) {
        reportOAuthDiagnostic(provider, "claims_invalid");
        redirectError(res, "email_unavailable");
        return;
      }
      const verifiedEmail = email.data.toLowerCase();
      identity.email = verifiedEmail;
      if (await store.findUserByEmail(verifiedEmail)) {
        redirectError(res, "account_conflict");
        return;
      }

      let user: OAuthPublicUser;
      try {
        user = await store.createClientWithSocial({
          provider,
          providerAccountId: identity.providerAccountId,
          email: verifiedEmail,
          username: usernameFor(identity, provider),
        });
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        const concurrentlyLinked = await store.findSocialAccount(provider, identity.providerAccountId);
        if (concurrentlyLinked?.role === "client") {
          user = concurrentlyLinked;
        } else {
          if (await store.findUserByEmail(verifiedEmail)) {
            redirectError(res, "account_conflict");
            return;
          }
          redirectError(res, "provider_error");
          return;
        }
      }
      if (user.role !== "client") {
        redirectError(res, "account_conflict");
        return;
      }
      const token = await createAccessToken(user.id, "client");
      setSessionCookie(res, token);
      res.redirect(302, new URL("/auth/callback", config.frontendUrl).toString());
    }));
  }

  return oauthRouter;
}
