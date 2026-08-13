import { createServer } from "node:http";

const port = Number(process.env.PORT ?? "4022");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("PORT must be an integer from 1 to 65535");
}

const baseUrl = new URL(process.env.AETHER_BASE_URL ?? "http://127.0.0.1:8402");
if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
  throw new Error("AETHER_BASE_URL must use http or https");
}

const allowed = new Map([
  ["/health", "GET"],
  ["/supported", "GET"],
  ["/verify", "POST"],
  ["/settle", "POST"],
]);

const server = createServer(async (request, response) => {
  const method = request.method ?? "";
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/close" && method === "POST") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"message":"closing"}');
    setImmediate(() => server.close());
    return;
  }
  if (allowed.get(path) !== method) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end('{"error":"not_found"}');
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  try {
    const target = new URL(path, baseUrl);
    const upstream = await fetch(target, {
      method,
      headers: {
        ...(request.headers["content-type"]
          ? { "content-type": request.headers["content-type"] }
          : {}),
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      },
      ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    let outcome: Record<string, string> = {};
    if (path === "/verify") {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as { invalidReason?: unknown };
        if (typeof parsed.invalidReason === "string") {
          outcome = { invalidReason: parsed.invalidReason };
        }
      } catch {
        // The response remains byte-for-byte unchanged; the harness will
        // diagnose malformed JSON itself.
      }
    }
    console.log(JSON.stringify({ event: "proxy_forward", path, status: upstream.status, ...outcome }));
    response.writeHead(upstream.status, {
      ...(upstream.headers.get("content-type")
        ? { "content-type": upstream.headers.get("content-type")! }
        : {}),
    });
    response.end(body);
  } catch {
    response.writeHead(502, { "content-type": "application/json" });
    response.end('{"error":"upstream_unavailable"}');
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Facilitator listening on :${port}`);
});
