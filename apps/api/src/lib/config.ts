import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { credentialFreeHttpUrlSchema } from "@query402/shared";
import { resolveApiDataPath } from "./storage/paths.js";
import { parseTrustedProxies } from "./client-address.js";

function normalizeOrigin(origin: string) {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

const MAX_CORS_ORIGIN_ENTRIES = 100;
const MAX_CORS_ORIGINS_BYTES = 8 * 1024;

export function parseCorsOrigins(value = ""): string[] {
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength > MAX_CORS_ORIGINS_BYTES) {
    throw new Error(`CORS_ORIGINS exceeds the maximum size of ${MAX_CORS_ORIGINS_BYTES} bytes`);
  }

  const origins = [...new Set(value.split(",").map(normalizeOrigin).filter(Boolean))];
  if (origins.length > MAX_CORS_ORIGIN_ENTRIES) {
    throw new Error(
      `CORS_ORIGINS exceeds the maximum of ${MAX_CORS_ORIGIN_ENTRIES} unique origins`
    );
  }

  return origins;
}

function loadEnv() {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../.env"),
    path.resolve(process.cwd(), "../../.env")
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      dotenv.config({ path: candidate });
      return;
    }
  }

  dotenv.config();
}

loadEnv();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT_API: z.coerce.number().default(3001),
  // 64 KiB. Passed to express.json as a byte limit (inclusive).
  API_JSON_BODY_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(64 * 1024),
  STELLAR_NETWORK: z.string().default("stellar:testnet"),
  STELLAR_RPC_URL: credentialFreeHttpUrlSchema.default("https://soroban-testnet.stellar.org"),
  X402_FACILITATOR_URL: credentialFreeHttpUrlSchema.default(
    "https://channels.openzeppelin.com/x402/testnet"
  ),
  X402_FACILITATOR_API_KEY: z.string().optional(),
  X402_PAY_TO_ADDRESS: z.string().min(10, "X402_PAY_TO_ADDRESS is required").optional(),
  API_BASE_URL: credentialFreeHttpUrlSchema.default("http://localhost:3001"),
  CORS_ORIGINS: z.string().optional(),
  // Empty (default): X-Forwarded-For / Forwarded are ignored and rate limits key on
  // the socket peer. Set only to the proxies that sit in front of the API.
  TRUSTED_PROXIES: z.string().optional(),
  TRUSTED_PROXY_HEADER: z.enum(["x-forwarded-for", "forwarded"]).default("x-forwarded-for"),
  DEMO_CLIENT_SECRET_KEY: z.string().optional(),
  DEMO_CLIENT_PUBLIC_KEY: z.string().optional(),
  BRAVE_API_KEY: z.string().optional(),
  SERPAPI_API_KEY: z.string().optional(),
  NEWS_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  DEMO_MODE: z.string().optional(),
  SPONSORSHIP_ENABLED: z.string().optional(),
  SPONSORSHIP_SIGNING_SECRET: z.string().optional(),
  SPONSORSHIP_GLOBAL_DAILY_BUDGET_USD: z.coerce.number().positive().default(10),
  SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD: z.coerce.number().positive().default(1),
  SPONSORSHIP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  CHALLENGE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(60),
  CHALLENGE_RATE_LIMIT_MAX_CLIENTS: z.coerce.number().int().positive().default(10_000),
  SPONSORSHIP_GRANT_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  SPONSORSHIP_CHALLENGE_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  SPONSORSHIP_DB_PATH: z.string().min(1).default("data/sponsorship.db"),
  IDEMPOTENCY_TTL_SECONDS: z.coerce.number().int().positive().default(86_400),
  ANALYTICS_DB_PATH: z.string().min(1).default("data/analytics.db"),
  ANALYTICS_STORAGE: z.enum(["sqlite", "memory"]).default("sqlite")
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success || !parsed.data) {
  throw new Error(`Invalid environment: ${parsed.error?.message ?? "unknown error"}`);
}

const env = parsed.data;

export const config = {
  ...env,
  corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
  trustedProxies: parseTrustedProxies(env.TRUSTED_PROXIES, env.TRUSTED_PROXY_HEADER),
  groqModel: env.GROQ_MODEL?.trim() || "llama-3.3-70b-versatile",
  demoMode: env.DEMO_MODE === "true",
  sponsorshipEnabled: env.SPONSORSHIP_ENABLED === "true",
  sponsorshipDbPath: resolveApiDataPath(env.SPONSORSHIP_DB_PATH),
  analyticsDbPath: resolveApiDataPath(env.ANALYTICS_DB_PATH),
  analyticsStorage: env.ANALYTICS_STORAGE
};

export function getFacilitatorConfigured(): boolean {
  return (
    !!env.X402_FACILITATOR_URL &&
    !!env.X402_FACILITATOR_API_KEY &&
    env.X402_FACILITATOR_API_KEY.length > 0
  );
}

/**
 * A sanitized snapshot of the deployment configuration.
 * Contains only booleans and safe enum values — never secrets, private keys, or auth headers.
 */
export interface ConfigSnapshot {
  network: string;
  demoMode: boolean;
  facilitatorConfigured: boolean;
  facilitatorApiKeyConfigured: boolean;
  payToConfigured: boolean;
  sponsorshipEnabled: boolean;
  sponsorshipSigningSecretConfigured: boolean;
  anyProviderKeyConfigured: boolean;
}

/** Safe to expose in public health/diagnostics responses — no secret values. */
export function getConfigSnapshot(): ConfigSnapshot {
  return {
    network: config.STELLAR_NETWORK,
    demoMode: config.demoMode,
    facilitatorConfigured: Boolean(config.X402_FACILITATOR_URL),
    facilitatorApiKeyConfigured: Boolean(config.X402_FACILITATOR_API_KEY),
    payToConfigured: Boolean(config.X402_PAY_TO_ADDRESS),
    sponsorshipEnabled: config.sponsorshipEnabled,
    sponsorshipSigningSecretConfigured: Boolean(config.SPONSORSHIP_SIGNING_SECRET),
    anyProviderKeyConfigured: Boolean(
      config.BRAVE_API_KEY || config.SERPAPI_API_KEY || config.NEWS_API_KEY || config.GROQ_API_KEY
    )
  };
}

export function requirePayToAddress(): string {
  const addr = env.X402_PAY_TO_ADDRESS;
  if (!addr || addr.length === 0) {
    throw new Error("X402_PAY_TO_ADDRESS is not configured");
  }
  return addr;
}
