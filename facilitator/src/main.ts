import { serve } from "@hono/node-server";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

import { createApp } from "./app.js";
import {
  createEmbeddingIndexer,
  createEmbeddingRanker,
  OpenRouterEmbeddingClient,
} from "./bazaar/embeddings.js";
import { createBazaarCatalog } from "./bazaar/index.js";
import { parseConfig, redactSecrets } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { createStellarNetworkEngine } from "./engine.js";
import { createSettlementStore } from "./idempotency.js";

async function main(): Promise<void> {
  const config = parseConfig();
  const pool = new Pool({ connectionString: config.databaseUrl });
  await runMigrations(pool, fileURLToPath(new URL("../migrations", import.meta.url)));

  const engines = Object.values(config.networks).map((network) =>
    createStellarNetworkEngine({
      network: network.network,
      rpcUrl: network.rpcUrl,
      horizonUrl: network.horizonUrl,
      channelSecrets: network.channelSecrets,
      feeSecret: network.feeSecret,
      uptoSpenderSecret: network.uptoSpenderSecret,
      requireApiKey: network.requireApiKey,
      kitBindingMode: config.kitBindingMode,
    }),
  );
  const engineByNetwork = new Map(engines.map((engine) => [engine.network, engine]));
  const settlementStore = createSettlementStore(pool, {
    lockTimeoutMs: config.settleLockTimeoutMs,
  });
  const embeddingClient = config.searchRerank.provider === "openrouter"
    ? new OpenRouterEmbeddingClient({
      apiKey: config.searchRerank.apiKey,
      model: config.searchRerank.model,
    })
    : undefined;
  const embeddingIndexer = embeddingClient && config.searchRerank.provider === "openrouter"
    ? createEmbeddingIndexer(
      pool,
      embeddingClient,
      config.searchRerank.model,
      {
        documentTimeoutMs: config.searchRerank.timeoutMs,
        backfillTimeoutMs: config.searchRerank.backfillTimeoutMs,
      },
    )
    : undefined;
  const ranker = embeddingClient && config.searchRerank.provider === "openrouter"
    ? createEmbeddingRanker(
      pool,
      embeddingClient,
      config.searchRerank.model,
      {
        timeoutMs: config.searchRerank.timeoutMs,
        minQueryWords: config.searchRerank.minQueryWords,
      },
    )
    : undefined;
  const catalog = createBazaarCatalog(pool, {
    ingestBudgetMs: config.bazaarIngestBudgetMs,
    searchArrayKey: config.bazaarSearchArrayKey,
    ranker,
    onListing: embeddingIndexer?.index,
  });
  for (const pending of await settlementStore.pendingSubmissions()) {
    const engine = engineByNetwork.get(pending.network as "stellar:testnet" | "stellar:pubnet");
    if (!engine || !engine.recoverSubmission(
      pending.evidence,
      async (status) => {
        await settlementStore.reconcileSubmitted(
          pending.authKey,
          pending.network,
          pending.evidence,
          status,
        );
      },
    )) {
      throw new Error(`Cannot quarantine pending settlement channel for ${pending.network}`);
    }
  }
  const app = createApp({
    engines,
    settlementStore,
    catalog,
    checkDb: async () => {
      await pool.query("select 1");
    },
    uiDirectory: fileURLToPath(new URL("../../ui", import.meta.url)),
  });

  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (config.idempotencySweepMs > 0) {
    sweepTimer = setInterval(() => {
      void settlementStore.sweepStale({
        staleAfterMs: config.staleSubmittingMs,
        getTransaction: async (network, evidence) =>
          engineByNetwork.get(network as "stellar:testnet" | "stellar:pubnet")?.rpc
            ?.transactionStatus(evidence) ?? "indeterminate",
      }).catch(() => {
        console.error(JSON.stringify({ event: "idempotency_sweep_failed" }));
      });
    }, config.idempotencySweepMs);
    sweepTimer.unref();
  }

  const server = serve({ fetch: app.fetch, port: config.port }, () => {
    console.log(`x402-stellar-facilitator listening on :${config.port}`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (sweepTimer) clearInterval(sweepTimer);
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(redactSecrets(message));
  process.exitCode = 1;
});
