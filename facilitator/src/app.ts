import { Hono } from "hono";

export interface AppDependencies {
  checkDb?: () => Promise<void>;
}

export function createApp(deps: AppDependencies) {
  const app = new Hono();

  app.get("/health", async (context) => {
    let status = "ok";
    let db = "not_configured";

    if (deps.checkDb) {
      try {
        await deps.checkDb();
        db = "ok";
      } catch {
        status = "degraded";
        db = "error";
      }
    }

    return context.json({
      status,
      service: "x402-stellar-facilitator",
      networks: [],
      db,
    });
  });

  app.notFound((context) => context.json({ error: "not_found" }, 404));
  app.onError((_error, context) =>
    context.json({ error: "internal_error" }, 500),
  );

  return app;
}
