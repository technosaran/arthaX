import * as Sentry from "@sentry/nextjs";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

export async function register() {
  if (process.env.NEXT_PHASE !== "phase-production-build") {
    validateEnvironmentIsolation({ context: "server" });
  }

  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

// Capture errors from Server Components, middleware, and proxies
export const onRequestError = Sentry.captureRequestError;
