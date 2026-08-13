import { describe, expect, it } from "vitest";

import { boundedFetch } from "../src/bounded-fetch.js";

const responseWithUrl = (body: BodyInit | null, init: ResponseInit, url: string): Response => {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
};

describe("boundedFetch", () => {
  it("buffers successful responses within the limit and preserves their URL", async () => {
    const url = "https://seller.example/data";
    const fetchLike: typeof fetch = async () => responseWithUrl(
      "paid body",
      { status: 200, headers: { "content-type": "text/plain" } },
      url,
    );
    const wrapped = boundedFetch(fetchLike, { timeoutMs: 1_000, maxResponseBytes: 32 });

    const response = await wrapped(url);

    expect(response.url).toBe(url);
    expect(await response.text()).toBe("paid body");
  });

  it("rejects a declared body larger than the configured maximum", async () => {
    const fetchLike: typeof fetch = async () => responseWithUrl(
      "oversized",
      { status: 200, headers: { "content-length": "999" } },
      "https://seller.example/data",
    );
    const wrapped = boundedFetch(fetchLike, { timeoutMs: 1_000, maxResponseBytes: 8 });

    await expect(wrapped("https://seller.example/data")).rejects.toThrow(
      "response exceeded the configured byte limit",
    );
  });

  it("rejects a streaming body as soon as its cumulative size crosses the limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("1234"));
        controller.enqueue(new TextEncoder().encode("5678"));
        controller.close();
      },
    });
    const fetchLike: typeof fetch = async () => responseWithUrl(
      stream,
      { status: 200 },
      "https://seller.example/data",
    );
    const wrapped = boundedFetch(fetchLike, { timeoutMs: 1_000, maxResponseBytes: 7 });

    await expect(wrapped("https://seller.example/data")).rejects.toThrow(
      "response exceeded the configured byte limit",
    );
  });

  it("times out a fetch that never resolves", async () => {
    const fetchLike: typeof fetch = async () => new Promise<Response>(() => undefined);
    const wrapped = boundedFetch(fetchLike, { timeoutMs: 10, maxResponseBytes: 32 });

    await expect(wrapped("https://seller.example/data")).rejects.toThrow(
      "request exceeded the configured total timeout",
    );
  });
});
