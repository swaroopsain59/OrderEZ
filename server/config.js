import "dotenv/config";
import { randomBytes } from "node:crypto";

function normalizeOrigin(value) {
  const trimmed = String(value ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    return "";
  }

  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}

function parseOriginList(rawValue) {
  return String(rawValue ?? "")
    .split(",")
    .map((entry) => normalizeOrigin(entry))
    .filter(Boolean);
}

function addLocalhostVariants(origins, origin) {
  if (!origin) {
    return origins;
  }

  origins.add(origin);

  try {
    const url = new URL(origin);
    if (url.hostname === "localhost") {
      origins.add(`${url.protocol}//127.0.0.1${url.port ? `:${url.port}` : ""}`);
    } else if (url.hostname === "127.0.0.1") {
      origins.add(`${url.protocol}//localhost${url.port ? `:${url.port}` : ""}`);
    }
  } catch {
    // Keep the configured origin as-is if parsing fails.
  }

  return origins;
}

function resolveDbConfig() {
  const connectionUrl = String(process.env.MYSQL_URL ?? process.env.DATABASE_URL ?? "").trim();
  const sslMode = String(process.env.MYSQL_SSL ?? "").trim().toLowerCase();
  const ssl =
    sslMode === "true" || sslMode === "required"
      ? { rejectUnauthorized: true }
      : sslMode === "skip-verify" || sslMode === "no-verify"
        ? { rejectUnauthorized: false }
        : undefined;

  if (connectionUrl) {
    const parsed = new URL(connectionUrl);
    return {
      host: parsed.hostname,
      port: Number(parsed.port) || 3306,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.replace(/^\//, ""),
      ssl:
        ssl ??
        (parsed.searchParams.get("ssl-mode")?.toUpperCase() === "REQUIRED"
          ? { rejectUnauthorized: false }
          : undefined),
    };
  }

  return {
    host: process.env.MYSQL_HOST ?? "127.0.0.1",
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER ?? "root",
    password: process.env.MYSQL_PASSWORD ?? "",
    database: process.env.MYSQL_DATABASE ?? "orderez",
    ssl,
  };
}

const isProduction = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT) || 4000;

const configuredClientOrigins = parseOriginList(process.env.CLIENT_ORIGIN);
const configuredAppOrigins = parseOriginList(process.env.APP_ORIGIN);
const renderExternalOrigin = normalizeOrigin(process.env.RENDER_EXTERNAL_URL);

const clientOrigin =
  configuredClientOrigins[0] ||
  (isProduction ? configuredAppOrigins[0] : "") ||
  "http://localhost:5173";

const appOrigin =
  configuredAppOrigins[0] ||
  renderExternalOrigin ||
  `http://localhost:${port}`;

const allowedOrigins = new Set();
for (const origin of [
  ...configuredClientOrigins,
  ...configuredAppOrigins,
  renderExternalOrigin,
  clientOrigin,
  appOrigin,
]) {
  addLocalhostVariants(allowedOrigins, origin);
}

const adminPasscode = String(process.env.ADMIN_PASSCODE ?? "").trim();
const adminTokenSecret =
  String(process.env.ADMIN_TOKEN_SECRET ?? "").trim() ||
  (isProduction ? "" : randomBytes(32).toString("hex"));

export const config = {
  isProduction,
  port,
  clientOrigin,
  appOrigin,
  clientOrigins: [...allowedOrigins],
  adminPasscode,
  adminTokenSecret,
  adminTokenTtlMs: Number(process.env.ADMIN_TOKEN_TTL_MS) || 1000 * 60 * 60 * 12,
  createDatabaseIfMissing: process.env.MYSQL_CREATE_DATABASE === "true",
  seedDefaults: process.env.SEED_DEFAULTS !== "false",
  db: resolveDbConfig(),
};

export function validateProductionConfig() {
  if (!config.isProduction) {
    return;
  }

  const missing = [];
  if (!configuredClientOrigins.length) missing.push("CLIENT_ORIGIN");
  if (!config.adminPasscode) missing.push("ADMIN_PASSCODE");
  if (!config.adminTokenSecret) missing.push("ADMIN_TOKEN_SECRET");
  if (!config.db.host || !config.db.user || !config.db.database) {
    missing.push("MYSQL_HOST / MYSQL_USER / MYSQL_DATABASE (or MYSQL_URL)");
  }

  if (missing.length) {
    throw new Error(`Missing required production environment variables: ${missing.join(", ")}`);
  }

  if (config.adminPasscode === "1234") {
    throw new Error("Insecure default ADMIN_PASSCODE ('1234') is not allowed in production.");
  }
}
