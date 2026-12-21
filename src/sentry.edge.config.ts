import * as Sentry from "@sentry/nextjs";
import { scrubSentryEvent } from "@/utils/sentryScrub";

const dsn = process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    traceLifecycle: "static",
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,
    // Enables Tracing
    tracesSampleRate: process.env.NODE_ENV === "development" ? 1.0 : 0.1,
  });
}
