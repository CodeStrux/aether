export type BoundedFetchOptions = Readonly<{
  timeoutMs: number;
  maxResponseBytes: number;
}>;

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function cancel(body: ReadableStream<Uint8Array> | null, reason?: unknown): void {
  if (body !== null) void body.cancel(reason).catch(() => undefined);
}

function preserveUrl(response: Response, sourceUrl: string): Response {
  if (sourceUrl === "") return response;
  Object.defineProperty(response, "url", {
    value: sourceUrl,
    configurable: false,
    enumerable: false,
  });
  return response;
}

export const boundedFetch = (
  fetchLike: typeof globalThis.fetch,
  options: BoundedFetchOptions,
): typeof globalThis.fetch => {
  const timeoutMs = positiveSafeInteger(options.timeoutMs, "timeoutMs");
  const maxResponseBytes = positiveSafeInteger(options.maxResponseBytes, "maxResponseBytes");

  return async (input, init) => {
    const controller = new AbortController();
    const timeoutError = new Error("request exceeded the configured total timeout");
    let rejectAbort: (reason: unknown) => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const abort = (reason: unknown) => {
      if (controller.signal.aborted) return;
      controller.abort(reason);
      rejectAbort(reason);
    };
    const timer = setTimeout(() => abort(timeoutError), timeoutMs);
    const upstreamSignal = init?.signal;
    const onUpstreamAbort = () => abort(
      upstreamSignal?.reason ?? new Error("request aborted"),
    );
    if (upstreamSignal?.aborted === true) onUpstreamAbort();
    else upstreamSignal?.addEventListener("abort", onUpstreamAbort, { once: true });

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await Promise.race([
        fetchLike(input, { ...init, signal: controller.signal }),
        aborted,
      ]);
      if (!response.ok || response.body === null) {
        cancel(response.body);
        return response;
      }

      const declaredLength = response.headers.get("content-length");
      if (
        declaredLength !== null &&
        /^\d+$/u.test(declaredLength) &&
        Number(declaredLength) > maxResponseBytes
      ) {
        cancel(response.body, "response exceeded the configured byte limit");
        throw new Error("response exceeded the configured byte limit");
      }

      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const next = await Promise.race([reader.read(), aborted]);
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxResponseBytes) {
          void reader.cancel("response exceeded the configured byte limit").catch(() => undefined);
          throw new Error("response exceeded the configured byte limit");
        }
        chunks.push(next.value);
      }

      const body = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return preserveUrl(new Response(total === 0 ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }), response.url);
    } catch (error) {
      if (reader !== undefined) void reader.cancel(error).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
      upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
    }
  };
};
