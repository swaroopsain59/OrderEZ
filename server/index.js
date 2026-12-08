import express from "express";
import cors from "cors";
import { createServer } from "node:http";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import QRCode from "qrcode";
import { Server as SocketServer } from "socket.io";
import { createDatabasePool } from "./db.js";
import { config, validateProductionConfig } from "./config.js";
import {
  clearWaiterCall,
  createOrder,
  createMenuItem,
  createRestaurant,
  createWaiterCall,
  cancelOrder,
  getAdminOrders,
  getAdminOrderHistory,
  getAdminMenu,
  getDashboardSummary,
  getLatestOrderForTable,
  getRestaurantMenu,
  getRestaurants,
  getRestaurantTables,
  verifyAdminPasscode,
  deleteMenuItem,
  updateOrderStatus,
  updateMenuItem,
  getRestaurantPublicContext,
  getWaiterCalls,
} from "./platformRepository.js";

const distDir = resolve("dist");
const distIndex = resolve(distDir, "index.html");

function normalizeOrigin(origin) {
  return String(origin ?? "").trim().replace(/\/+$/, "");
}

function isAllowedOrigin(origin) {
  if (!origin) {
    return true;
  }

  return config.clientOrigins.includes(normalizeOrigin(origin));
}

function signAdminToken(slug) {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      sub: "admin",
      slug,
      iat: now,
      exp: now + config.adminTokenTtlMs,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", config.adminTokenSecret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function verifyAdminToken(token, expectedSlug) {
  if (typeof token !== "string" || !token.includes(".")) {
    return false;
  }

  const [payload, signature] = token.split(".");
  if (!payload || !signature) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac("sha256", config.adminTokenSecret)
    .update(payload)
    .digest("base64url");

  const actualBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSignature);
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed?.sub === "admin" && parsed?.slug === expectedSlug && Number(parsed?.exp) > Date.now();
  } catch {
    return false;
  }
}

async function bootstrap() {
  validateProductionConfig();
  const pool = await createDatabasePool();
  const app = express();
  const server = createServer(app);
  const io = new SocketServer(server, {
    cors: {
      origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin));
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  app.set("trust proxy", 1);
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin));
      },
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: true,
    }),
  );
  app.use(express.json());

  app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
  });

  app.get("/api/restaurants", async (_request, response, next) => {
    try {
      response.json(await getRestaurants(pool));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/platform/restaurants", async (request, response, next) => {
    try {
      const restaurant = await createRestaurant(pool, request.body);
      response.status(201).json(restaurant);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/restaurants/:restaurantSlug/context/:tableCode", async (request, response, next) => {
    try {
      response.json(await getRestaurantPublicContext(pool, request.params.restaurantSlug, request.params.tableCode));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/restaurants/:restaurantSlug/menu", async (request, response, next) => {
    try {
      response.json(await getRestaurantMenu(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/restaurants/:restaurantSlug/orders/latest/:tableCode", async (request, response, next) => {
    try {
      response.json(await getLatestOrderForTable(pool, request.params.restaurantSlug, request.params.tableCode));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/public/restaurants/:restaurantSlug/orders", async (request, response, next) => {
    try {
      const order = await createOrder(pool, request.params.restaurantSlug, request.body);
      await emitUpdates(io, pool, request.params.restaurantSlug, order.tableCode);
      response.status(201).json(order);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/public/restaurants/:restaurantSlug/orders/:orderId/cancel", async (request, response, next) => {
    try {
      const order = await cancelOrder(
        pool,
        request.params.restaurantSlug,
        request.params.orderId,
        request.body.tableCode,
      );
      await emitUpdates(io, pool, request.params.restaurantSlug, order.tableCode);
      response.json(order);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/public/restaurants/:restaurantSlug/waiter-calls", async (request, response, next) => {
    try {
      await createWaiterCall(pool, request.params.restaurantSlug, request.body.tableCode);
      await emitUpdates(io, pool, request.params.restaurantSlug, request.body.tableCode);
      response.status(201).json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/restaurants/:restaurantSlug/tables/:tableCode/qr", async (request, response, next) => {
    try {
      const context = await getRestaurantPublicContext(
        pool,
        request.params.restaurantSlug,
        request.params.tableCode,
      );
      const encodedSlug = encodeURIComponent(context.restaurant.slug);
      const encodedTable = encodeURIComponent(context.table.tableCode);
      const targetUrl = `${config.clientOrigin}/r/${encodedSlug}/table/${encodedTable}`;
      const svg = await QRCode.toString(targetUrl, { type: "svg", margin: 1, width: 320 });
      response.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      response.setHeader("Cache-Control", "public, max-age=300");
      if (request.query.download === "1" || request.query.download === "true") {
        const filename = `${context.restaurant.slug}-${context.table.tableCode}-qr.svg`;
        response.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      }
      response.send(svg);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/restaurants/:restaurantSlug/login", async (request, response, next) => {
    try {
      const auth = await verifyAdminPasscode(pool, request.params.restaurantSlug, request.body?.passcode ?? "");
      if (!auth.isValid) {
        response.status(401).json({ message: "Invalid passcode." });
        return;
      }

      const token = signAdminToken(auth.restaurant.slug);
      response.json({ token, restaurant: auth.restaurant });
    } catch (error) {
      next(error);
    }
  });

  app.use("/api/admin/restaurants/:restaurantSlug", (request, response, next) => {
    const authHeader = request.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!verifyAdminToken(token, request.params.restaurantSlug)) {
      response.status(401).json({ message: "Unauthorized." });
      return;
    }
    next();
  });

  app.get("/api/admin/restaurants/:restaurantSlug/orders", async (request, response, next) => {
    try {
      response.json(await getAdminOrders(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/admin/restaurants/:restaurantSlug/orders/history", async (request, response, next) => {
    try {
      response.json(await getAdminOrderHistory(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/admin/restaurants/:restaurantSlug/summary", async (request, response, next) => {
    try {
      response.json(await getDashboardSummary(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/admin/restaurants/:restaurantSlug/waiter-calls", async (request, response, next) => {
    try {
      response.json(await getWaiterCalls(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/admin/restaurants/:restaurantSlug/tables", async (request, response, next) => {
    try {
      response.json(await getRestaurantTables(pool, request.params.restaurantSlug, config.clientOrigin));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/admin/restaurants/:restaurantSlug/menu", async (request, response, next) => {
    try {
      response.json(await getAdminMenu(pool, request.params.restaurantSlug));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/admin/restaurants/:restaurantSlug/menu", async (request, response, next) => {
    try {
      response.status(201).json(await createMenuItem(pool, request.params.restaurantSlug, request.body));
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/admin/restaurants/:restaurantSlug/menu/:menuItemId", async (request, response, next) => {
    try {
      response.json(await updateMenuItem(pool, request.params.restaurantSlug, request.params.menuItemId, request.body));
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/admin/restaurants/:restaurantSlug/menu/:menuItemId", async (request, response, next) => {
    try {
      response.json(await deleteMenuItem(pool, request.params.restaurantSlug, request.params.menuItemId));
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/admin/restaurants/:restaurantSlug/orders/:orderId/status", async (request, response, next) => {
    try {
      const order = await updateOrderStatus(pool, request.params.restaurantSlug, request.params.orderId, request.body.status);
      await emitUpdates(io, pool, request.params.restaurantSlug, order.tableCode);
      response.json(order);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/admin/restaurants/:restaurantSlug/waiter-calls/:callId", async (request, response, next) => {
    try {
      io.emit("waiter-calls:updated", {
        restaurantSlug: request.params.restaurantSlug,
        waiterCalls: await clearWaiterCall(pool, request.params.restaurantSlug, request.params.callId),
      });
      io.emit("dashboard:updated", {
        restaurantSlug: request.params.restaurantSlug,
        summary: await getDashboardSummary(pool, request.params.restaurantSlug),
      });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  if (existsSync(distIndex)) {
    app.use(express.static(distDir));

    app.get(/^\/(?!api).*/, (_request, response) => {
      response.sendFile(distIndex);
    });
  } else {
    app.get("/", (_request, response) => {
      response.json({ ok: true, service: "orderez-api" });
    });
  }

  app.use((error, _request, response, _next) => {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    response.status(status).json({ message: error.message || "Unexpected server error." });
  });

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`OrderEZ API listening on http://localhost:${config.port}`);
  });
}

async function emitUpdates(io, pool, restaurantSlug, tableCode) {
  io.emit("order:updated", {
    restaurantSlug,
    tableCode,
    latestOrder: await getLatestOrderForTable(pool, restaurantSlug, tableCode),
  });
  io.emit("waiter-calls:updated", {
    restaurantSlug,
    waiterCalls: await getWaiterCalls(pool, restaurantSlug),
  });
  io.emit("dashboard:updated", {
    restaurantSlug,
    summary: await getDashboardSummary(pool, restaurantSlug),
  });
}

bootstrap().catch((error) => {
  console.error("Failed to start OrderEZ API:", error);
  process.exit(1);
});
