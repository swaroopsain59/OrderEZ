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

function normalizePemCertificate(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) {
    return "";
  }

  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  return unquoted.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
}

function resolveSslConfig({ host, sslMode, urlSslMode }) {
  const sslCa = normalizePemCertificate(process.env.MYSQL_SSL_CA);

  if (sslMode === "skip-verify" || sslMode === "no-verify") {
    throw new Error(
      "Insecure MYSQL_SSL mode is not allowed. Set MYSQL_SSL=true and provide the PEM certificate in MYSQL_SSL_CA.",
    );
  }

  if (sslCa && (!sslCa.includes("-----BEGIN CERTIFICATE-----") || !sslCa.includes("-----END CERTIFICATE-----"))) {
    throw new Error(
      "Invalid MYSQL_SSL_CA value. Provide valid PEM certificate contents starting with '-----BEGIN CERTIFICATE-----'.",
    );
  }

  const isAivenHost = String(host ?? "").trim().toLowerCase().endsWith(".aivencloud.com");
  const sslEnabledByMode = ["true", "1", "required", "verify-ca", "verify-full"].includes(sslMode);
  const sslEnabledByUrl = ["REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY"].includes(urlSslMode);
  const sslRequired = Boolean(sslCa) || sslEnabledByMode || sslEnabledByUrl || isAivenHost;

  if (!sslRequired) {
    return undefined;
  }

  if (!sslCa) {
    throw new Error(
      "Missing MYSQL_SSL_CA environment variable. SSL is enabled for MySQL; provide the Aiven CA certificate PEM in MYSQL_SSL_CA.",
    );
  }

  return {
    ca: sslCa,
    rejectUnauthorized: true,
  };
}

function resolveDbConfig() {
  const connectionUrl = String(process.env.MYSQL_URL ?? process.env.DATABASE_URL ?? "").trim();
  const sslMode = String(process.env.MYSQL_SSL ?? "").trim().toLowerCase();

  if (connectionUrl) {
    const parsed = new URL(connectionUrl);
    const host = parsed.hostname;
    const urlSslMode = String(parsed.searchParams.get("ssl-mode") ?? "").trim().toUpperCase();
    const ssl = resolveSslConfig({ host, sslMode, urlSslMode });

    return {
      host,
      port: Number(parsed.port) || 3306,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.replace(/^\//, ""),
      ...(ssl ? { ssl } : {}),
    };
  }

  const host = process.env.MYSQL_HOST ?? "127.0.0.1";
  const ssl = resolveSslConfig({ host, sslMode, urlSslMode: "" });

  return {
    host,
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER ?? "root",
    password: process.env.MYSQL_PASSWORD ?? "",
    database: process.env.MYSQL_DATABASE ?? "orderez",
    ...(ssl ? { ssl } : {}),
  };
}

function isLocalhostOrigin(origin) {
  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

const isProduction = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT) || 4000;

const configuredClientOrigins = parseOriginList(process.env.CLIENT_ORIGIN);
const configuredAppOrigins = parseOriginList(process.env.APP_ORIGIN);
const renderExternalOrigin = normalizeOrigin(process.env.RENDER_EXTERNAL_URL);

const primaryConfiguredClientOrigin =
  (isProduction
    ? configuredClientOrigins.find((origin) => !isLocalhostOrigin(origin))
    : undefined) || configuredClientOrigins[0];

const clientOrigin =
  primaryConfiguredClientOrigin ||
  (isProduction ? configuredAppOrigins.find((origin) => !isLocalhostOrigin(origin)) || configuredAppOrigins[0] : "") ||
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
