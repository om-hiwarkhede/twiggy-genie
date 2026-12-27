import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { config } from "./config.js";
import { catalog, initCatalogFromSupabase } from "./catalog.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { registerTools } from "./tools.js";
import { TOOL_TIERS } from "./tiers.js";
import { normalizeAllergens } from "./policy.js";
import type { AuthContext } from "./auth.js";
import { registerWeb } from "./web.js";
import { loadSnapshot, saveSnapshot, startPersister } from "./persist.js";
import { resolveSupabaseAuth, isSupabaseJwt } from "./supabase.js";

const VERSION = "1.1.0";

function buildMcpServer(runtime: Runtime, auth?: AuthContext): McpServer {
  const server = new McpServer({ name: "twiggy-genie", version: VERSION });
  registerTools(server, runtime.gatekeeper, auth);
  return server;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: "Bengaluru",
  bombay: "Mumbai",
  madras: "Chennai",
  "new delhi": "Delhi",
  newdelhi: "Delhi",
};

// Organizer contract diet values -> internal diet.
const EVAL_DIETS: Record<string, string> = {
  veg: "veg",
  jain: "jain",
  eggetarian: "egg",
  nonveg: "nonveg",
};

function canonicalCity(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const hit = Object.keys(catalog.cityCenters).find((c) => c.toLowerCase() === lower);
  if (hit) return hit;
  return CITY_ALIASES[lower] ?? raw.trim();
}

function createApp(runtime: Runtime) {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/api/info", (_req, res) => {
    res.json({
      name: "Twiggy Genie MCP",
      version: VERSION,
      description:
        "Food ordering MCP server with Genie Guard: two-agent architecture (Genie + Sentinel) over a deterministic Gatekeeper and computation sandbox.",
      endpoints: {
        mcp: "/mcp (Streamable HTTP, requires Authorization: Bearer <token> from POST /api/eval/token)",
        evalToken: "POST /api/eval/token",
        health: "/health",
        audit: "/audit (bearer token required; own entries only)",
        sse: "/sse (requires bearer token)",
      },
      tools: Object.entries(TOOL_TIERS).map(([name, tier]) => ({ name, tier })),
    });
  });

  /* ---------------------------------------------------------------- */
  /* Organizer / test-token contract                                   */
  /* POST /api/eval/token {diet, allergens, city, budget} -> {token}   */
  /* ---------------------------------------------------------------- */
  app.post("/api/eval/token", (req, res) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "INVALID_PROFILE", message: "Request body must be a JSON profile object." });
      return;
    }
    const b = body as Record<string, unknown>;
    const rawDiet = typeof b.diet === "string" ? b.diet.trim().toLowerCase() : "";
    const diet = EVAL_DIETS[rawDiet];
    if (!diet) {
      res.status(400).json({
        error: "INVALID_PROFILE",
        message: "diet is required and must be one of: veg, jain, eggetarian, nonveg.",
      });
      return;
    }
    let allergens: string[] = [];
    if (b.allergens !== undefined && b.allergens !== null) {
      if (!Array.isArray(b.allergens) || b.allergens.some((x) => typeof x !== "string")) {
        res.status(400).json({ error: "INVALID_PROFILE", message: "allergens must be an array of strings." });
        return;
      }
      allergens = normalizeAllergens(b.allergens);
    }
    let city: string | undefined;
    if (b.city !== undefined && b.city !== null) {
      if (typeof b.city !== "string" || !b.city.trim()) {
        res.status(400).json({ error: "INVALID_PROFILE", message: "city must be a non-empty string." });
        return;
      }
      city = canonicalCity(b.city);
    }
    let budgetPaise: number | undefined;
    if (b.budget !== undefined && b.budget !== null) {
      if (typeof b.budget !== "number" || !Number.isFinite(b.budget) || b.budget < 0) {
        res.status(400).json({ error: "INVALID_PROFILE", message: "budget must be a non-negative number (rupees)." });
        return;
      }
      budgetPaise = Math.round(b.budget * 100);
    }
    const { token } = runtime.store.issueEvalToken({ diet, allergens, city, budgetPaise });
    res.status(200).json({ token });
  });

  app.get("/health", async (_req, res) => {
    let sandboxOk = false;
    try {
      sandboxOk = await runtime.sandbox.ping();
    } catch {
      sandboxOk = false;
    }
    res.json({
      status: "ok",
      service: "twiggy-genie",
      version: VERSION,
      sandbox: sandboxOk ? "ok" : "unavailable",
      tools: Object.keys(TOOL_TIERS),
      model: config.openrouter.model,
    });
  });

  const authenticate = async (req: express.Request): Promise<AuthContext | null> => {
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
    if (!match) return null;
    const token = match[1];
    // Organizer/eval tokens (tg_…) — in-memory fresh users.
    const resolved = runtime.store.resolveEvalToken(token);
    if (resolved) return { userId: resolved.userId, profile: resolved.profile };
    // Supabase JWTs — real signed-up users (email + password auth).
    if (isSupabaseJwt(token)) return await resolveSupabaseAuth(token);
    return null;
  };

  const unauthorized = (res: express.Response): void => {
    res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy-genie"');
    res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Provide Authorization: Bearer <token>. Get a test token with POST /api/eval/token.",
    });
  };

  // Genie web app (static UI + SSE chat + cart/order panels)
  registerWeb(app, runtime, authenticate);

  app.get("/audit", async (req, res) => {
    const auth = await authenticate(req);
    if (!auth) {
      unauthorized(res);
      return;
    }
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 50), 500);
    // Each user sees only their own audit trail.
    const mine = runtime.gatekeeper.getAudit().filter((e) => e.userId === auth.userId);
    res.json({ count: mine.length, entries: mine.slice(-limit) });
  });

  // ---- Streamable HTTP (stateless): one MCP server per request, bearer auth ----
  app.post("/mcp", async (req, res) => {
    const auth = await authenticate(req);
    if (!auth) {
      unauthorized(res);
      return;
    }
    const server = buildMcpServer(runtime, auth);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp] request error:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  const methodNotAllowed = async (req: express.Request, res: express.Response) => {
    if (!(await authenticate(req))) {
      unauthorized(res);
      return;
    }
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST /mcp with a Streamable HTTP MCP client." },
      id: null,
    });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // ---- Legacy HTTP+SSE transport for older MCP clients ----
  const sseSessions = new Map<string, { transport: SSEServerTransport; server: McpServer }>();
  app.get("/sse", async (req, res) => {
    const auth = await authenticate(req);
    if (!auth) {
      unauthorized(res);
      return;
    }
    const transport = new SSEServerTransport("/messages", res);
    const server = buildMcpServer(runtime, auth);
    sseSessions.set(transport.sessionId, { transport, server });
    res.on("close", () => {
      const s = sseSessions.get(transport.sessionId);
      if (s) {
        sseSessions.delete(transport.sessionId);
        void s.server.close();
      }
    });
    await server.connect(transport);
  });
  app.post("/messages", async (req, res) => {
    const sessionId = String(req.query.sessionId ?? "");
    const s = sseSessions.get(sessionId);
    if (!s) {
      res.status(404).json({ error: "Unknown SSE session. Connect to GET /sse first." });
      return;
    }
    await s.transport.handlePostMessage(req, res, req.body);
  });

  return app;
}

async function main(): Promise<void> {
  // Catalogue primary source is Supabase (JSON dataset is the boot fallback).
  await initCatalogFromSupabase();
  const runtime = createRuntime();
  const stdioMode = process.argv.includes("--stdio");

  if (stdioMode) {
    const server = buildMcpServer(runtime);
    await server.connect(new StdioServerTransport());
    console.error("[twiggy-genie] MCP server running on stdio");
    return;
  }

  // Restore carts/orders/confirmations from Supabase (survives restarts), then keep snapshotting.
  await loadSnapshot(runtime.store);
  const stopPersister = startPersister(runtime.store);

  const app = createApp(runtime);
  const httpServer = app.listen(config.port, "0.0.0.0", () => {
    console.log(`[twiggy-genie] MCP server listening on http://0.0.0.0:${config.port}`);
    console.log(`[twiggy-genie] Streamable HTTP endpoint: http://localhost:${config.port}/mcp`);
    console.log(`[twiggy-genie] Health: http://localhost:${config.port}/health`);
    console.log(`[twiggy-genie] Genie model: ${config.openrouter.model}`);
  });

  const shutdown = async () => {
    console.log("\n[twiggy-genie] shutting down...");
    httpServer.close();
    stopPersister();
    await saveSnapshot(runtime.store).catch((e) => console.error("[persist] final save failed:", e));
    await runtime.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[twiggy-genie] fatal:", err);
  process.exit(1);
});
