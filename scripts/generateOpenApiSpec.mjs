#!/usr/bin/env node
/**
 * ArthaX OpenAPI 3.1.0 Contract Generator & Validator
 *
 * Scans Next.js App Router API routes under `src/app/api/**\/route.ts`,
 * extracts HTTP methods, path parameters, and authentication/security policies,
 * and emits an OpenAPI 3.1.0 specification with standard envelope schemas.
 *
 * Usage:
 *   node scripts/generateOpenApiSpec.mjs [--out=scripts/openapi.arthax.json] [--check]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HTTP_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"];

function walkRouteFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRouteFiles(full, acc);
    } else if (entry.isFile() && entry.name === "route.ts") {
      acc.push(full);
    }
  }
  return acc;
}

function filePathToApiPath(apiRoot, routeFile) {
  const rel = path.relative(apiRoot, path.dirname(routeFile)).replace(/\\/g, "/");
  const segments = rel ? rel.split("/") : [];
  const openApiSegments = segments.map((seg) => {
    const catchAll = seg.match(/^\[\.\.\.(.+)\]$/);
    if (catchAll) return `{${catchAll[1]}}`;
    const param = seg.match(/^\[(.+)\]$/);
    if (param) return `{${param[1]}}`;
    return seg;
  });
  return `/api/${openApiSegments.join("/")}`;
}

function extractPathParams(openApiPath) {
  const params = [];
  const rx = /\{([^}]+)\}/g;
  let m;
  while ((m = rx.exec(openApiPath)) !== null) {
    params.push({
      name: m[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    });
  }
  return params;
}

function detectHttpMethods(source) {
  const found = new Set();
  for (const method of HTTP_METHODS) {
    const fnPattern = new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`);
    const constPattern = new RegExp(`export\\s+const\\s+${method}\\s*=`);
    if (fnPattern.test(source) || constPattern.test(source)) {
      found.add(method);
    }
  }
  return Array.from(found);
}

function detectSecuritySchemes(apiPath, source) {
  if (/verifyCronRequestAuth|CRON_SECRET/.test(source)) {
    return [{ cronSecret: [] }];
  }
  if (/ADMIN_API_KEY|x-admin-key/.test(source) && !/auth:\s*["']required["']/.test(source)) {
    return [{ adminKey: [] }];
  }
  if (/TELEGRAM_WEBHOOK_SECRET|x-telegram-bot-api-secret-token/.test(source)) {
    return [{ telegramWebhookSecret: [] }];
  }
  if (/resolveMcpUser|MCP_API_KEY|ax_mcp_/.test(source)) {
    return [{ bearerAuth: [] }, { cookieAuth: [] }];
  }
  if (/auth:\s*["']none["']/.test(source) || apiPath === "/api/health") {
    return [];
  }
  if (/auth:\s*["']required["']|getAuthenticatedUser|verifyUser|supabase\.auth\.getUser/.test(source)) {
    return [{ bearerAuth: [] }, { cookieAuth: [] }];
  }
  return [{ bearerAuth: [] }, { cookieAuth: [] }];
}

function inferTag(apiPath) {
  const clean = apiPath.replace(/^\/api\/(?:v1\/)?/, "");
  const first = clean.split("/")[0] || "system";
  return first.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function buildOpenApiSpec(repoRoot = process.cwd()) {
  const apiRoot = path.join(repoRoot, "src", "app", "api");
  const routeFiles = walkRouteFiles(apiRoot).sort();

  const paths = {};
  let totalOperations = 0;
  const emptyRoutes = [];

  for (const file of routeFiles) {
    const src = fs.readFileSync(file, "utf8");
    const apiPath = filePathToApiPath(apiRoot, file);
    const methods = detectHttpMethods(src);
    if (methods.length === 0) {
      emptyRoutes.push(path.relative(repoRoot, file).replace(/\\/g, "/"));
      continue;
    }

    const pathParams = extractPathParams(apiPath);
    const security = detectSecuritySchemes(apiPath, src);
    const tag = inferTag(apiPath);

    paths[apiPath] = {};
    for (const method of methods) {
      totalOperations += 1;
      const lower = method.toLowerCase();
      const opId = `${lower}_${apiPath.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`;
      const isMutation = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";

      const operation = {
        operationId: opId,
        tags: [tag],
        summary: `${method} ${apiPath}`,
        ...(pathParams.length > 0 ? { parameters: pathParams } : {}),
        ...(security.length > 0 ? { security } : {}),
        ...(isMutation && method !== "DELETE"
          ? {
              requestBody: {
                required: false,
                content: {
                  "application/json": {
                    schema: { type: "object", additionalProperties: true },
                  },
                },
              },
            }
          : {}),
        responses: {
          200: {
            description: "Success response envelope",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiSuccessEnvelope" },
              },
            },
          },
          400: {
            description: "Validation or malformed request error",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiErrorEnvelope" },
              },
            },
          },
          401: {
            description: "Authentication required",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiErrorEnvelope" },
              },
            },
          },
          429: {
            description: "Rate limit exceeded",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiErrorEnvelope" },
              },
            },
          },
          500: {
            description: "Internal server error",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiErrorEnvelope" },
              },
            },
          },
        },
      };

      paths[apiPath][lower] = operation;
    }
  }

  return {
    spec: {
      openapi: "3.1.0",
      info: {
        title: "ArthaX Financial Platform BFF & API",
        version: "2.0.0",
        description:
          "Generated OpenAPI 3.1 specification for ArthaX Next.js App Router API endpoints (/api/*).",
      },
      servers: [
        { url: "https://arthax.vercel.app", description: "Production (Vercel bom1)" },
        { url: "http://127.0.0.1:3000", description: "Local Development" },
      ],
      paths,
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
          cookieAuth: {
            type: "apiKey",
            in: "cookie",
            name: "sb-access-token",
          },
          cronSecret: {
            type: "apiKey",
            in: "header",
            name: "X-Cron-Secret",
          },
          adminKey: {
            type: "apiKey",
            in: "header",
            name: "X-Admin-Key",
          },
          telegramWebhookSecret: {
            type: "apiKey",
            in: "header",
            name: "X-Telegram-Bot-Api-Secret-Token",
          },
        },
        schemas: {
          ApiSuccessEnvelope: {
            type: "object",
            required: ["success"],
            properties: {
              success: { type: "boolean", const: true },
              data: {},
              meta: { type: "object", additionalProperties: true },
              metadata: { type: "object", additionalProperties: true },
              requestId: { type: "string" },
            },
          },
          ApiErrorEnvelope: {
            type: "object",
            required: ["success", "error"],
            properties: {
              success: { type: "boolean", const: false },
              error: { type: "string" },
              code: { type: "string" },
              details: {},
              requestId: { type: "string" },
            },
          },
        },
      },
    },
    stats: {
      routeFilesDiscovered: routeFiles.length,
      documentedPaths: Object.keys(paths).length,
      totalOperations,
      emptyRoutes,
    },
  };
}

function parseArg(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function main() {
  const outPath = parseArg("--out=");
  const checkOnly = process.argv.includes("--check");
  const { spec, stats } = buildOpenApiSpec(process.cwd());

  if (stats.documentedPaths === 0) {
    console.error("OpenAPI generation failed: 0 documented API paths discovered.");
    process.exit(1);
  }

  if (outPath) {
    const absOut = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  }

  if (checkOnly || !outPath) {
    console.log(JSON.stringify({ ok: true, ...stats }, null, 2));
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main();
}
