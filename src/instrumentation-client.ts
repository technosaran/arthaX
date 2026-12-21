import {
  init,
  captureRouterTransitionStart,
  addIntegration,
} from "@sentry/nextjs";
import { scrubSentryEvent } from "@/utils/sentryScrub";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  init({
    dsn,
    traceLifecycle: "static",
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent,

    // Enables Tracing
    tracesSampleRate: process.env.NODE_ENV === "development" ? 1.0 : 0.1,

    // Defer Session Replay bundle until after idle and record only on errors
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1.0,
  });

  if (typeof window !== "undefined") {
    const loadReplayDeferred = () => {
      import("@sentry/replay")
        .then(({ replayIntegration }) => {
          addIntegration(
            replayIntegration({
              maskAllText: true,
              blockAllMedia: true,
              maskAllInputs: true,
            })
          );
        })
        .catch(() => {});
    };

    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(loadReplayDeferred, { timeout: 5000 });
    } else {
      setTimeout(loadReplayDeferred, 3000);
    }
  }
}

export const onRouterTransitionStart = captureRouterTransitionStart;
