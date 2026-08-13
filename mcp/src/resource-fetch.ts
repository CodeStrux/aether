import {
  lookup as systemLookup,
  type LookupAddress,
  type LookupAllOptions,
} from "node:dns";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

type Resolver = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

type RequestFunction = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

export type PublicResourceFetchOptions = Readonly<{
  allowedPrivateHosts: readonly string[];
  maxRequestBytes?: number;
  resolver?: Resolver;
  httpRequest?: RequestFunction;
  httpsRequest?: RequestFunction;
}>;

export class ResourceTargetError extends Error {
  readonly code = "ERR_RESOURCE_TARGET" as const;

  constructor() {
    super("Resource target is not allowed by the public-egress boundary");
    this.name = "ResourceTargetError";
  }
}

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedIpv4.addSubnet(network, prefix, "ipv4");
}
const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blockedIpv6.addSubnet(network, prefix, "ipv6");
}

const canonicalHostname = (value: string): string =>
  value.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");

function globallyRoutable(address: string, reportedFamily?: number): boolean {
  const normalized = canonicalHostname(address);
  if (normalized.includes("%")) return false;
  const family = isIP(normalized);
  if (family === 0 || (reportedFamily !== undefined && family !== reportedFamily)) return false;
  return family === 4
    ? !blockedIpv4.check(normalized, "ipv4")
    : !blockedIpv6.check(normalized, "ipv6");
}

function exactAllowed(hostname: string, allowed: ReadonlySet<string>): boolean {
  return allowed.has(canonicalHostname(hostname));
}

export function createPinnedLookup(
  allowedPrivateHosts: readonly string[],
  resolver: Resolver = systemLookup as Resolver,
): LookupFunction {
  const allowed = new Set(allowedPrivateHosts.map(canonicalHostname));
  return (hostname, options, callback) => {
    const normalizedHostname = canonicalHostname(hostname);
    const literalFamily = isIP(normalizedHostname);
    const finish = (addresses: LookupAddress[]) => {
      if (
        addresses.length === 0 ||
        (!exactAllowed(normalizedHostname, allowed) &&
          addresses.some(({ address, family }) => !globallyRoutable(address, family)))
      ) {
        callback(new ResourceTargetError(), "", 0);
        return;
      }
      if (options.all === true) {
        callback(null, addresses);
        return;
      }
      const selected = addresses[0]!;
      callback(null, selected.address, selected.family);
    };

    if (literalFamily !== 0) {
      finish([{ address: normalizedHostname, family: literalFamily }]);
      return;
    }
    resolver(
      normalizedHostname,
      { all: true, family: options.family, hints: options.hints, verbatim: true },
      (error, addresses) => {
        if (error !== null) {
          callback(error, "", 0);
          return;
        }
        finish(addresses);
      },
    );
  };
}

function responseHeaders(message: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index < message.rawHeaders.length; index += 2) {
    headers.append(message.rawHeaders[index]!, message.rawHeaders[index + 1]!);
  }
  return headers;
}

function responseFrom(message: IncomingMessage, url: string, method: string): Response {
  const status = message.statusCode ?? 500;
  if (status < 200 || status > 599) {
    message.destroy(new ResourceTargetError());
    throw new ResourceTargetError();
  }
  const bodyless = method === "HEAD" || status === 204 || status === 205 || status === 304;
  if (bodyless) message.resume();
  const body = bodyless
    ? null
    : Readable.toWeb(message) as ReadableStream<Uint8Array>;
  const response = new Response(body, {
    status,
    statusText: message.statusMessage,
    headers: responseHeaders(message),
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function positiveLimit(value: number | undefined): number {
  const limit = value ?? 262_144;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new TypeError("maxRequestBytes must be a positive safe integer");
  }
  return limit;
}

export function publicResourceFetch(
  options: PublicResourceFetchOptions,
): typeof globalThis.fetch {
  const maxRequestBytes = positiveLimit(options.maxRequestBytes);
  const allowed = new Set(options.allowedPrivateHosts.map(canonicalHostname));
  const lookup = createPinnedLookup(
    options.allowedPrivateHosts,
    options.resolver ?? systemLookup as Resolver,
  );
  const requestHttp = options.httpRequest ?? httpRequest as RequestFunction;
  const requestHttps = options.httpsRequest ?? httpsRequest as RequestFunction;

  return async (input, init) => {
    let request: Request;
    let url: URL;
    try {
      request = new Request(input, init);
      url = new URL(request.url);
    } catch {
      throw new ResourceTargetError();
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== ""
    ) {
      throw new ResourceTargetError();
    }

    const hostname = canonicalHostname(url.hostname);
    const operatorAllowed = exactAllowed(hostname, allowed);
    const literalFamily = isIP(hostname);
    if (
      (url.protocol === "http:" && !operatorAllowed) ||
      (literalFamily !== 0 && !operatorAllowed && !globallyRoutable(hostname, literalFamily))
    ) {
      throw new ResourceTargetError();
    }

    const body = request.body === null
      ? undefined
      : new Uint8Array(await request.arrayBuffer());
    if (body !== undefined && body.byteLength > maxRequestBytes) {
      throw new ResourceTargetError();
    }
    const headers = Object.fromEntries(request.headers.entries());
    headers["accept-encoding"] = "identity";
    if (body !== undefined) headers["content-length"] = String(body.byteLength);

    return await new Promise<Response>((resolve, reject) => {
      const requestFunction = url.protocol === "https:" ? requestHttps : requestHttp;
      let outgoing: ClientRequest;
      try {
        outgoing = requestFunction(url, {
          method: request.method,
          headers,
          lookup,
          agent: false,
          signal: request.signal,
          ...(url.protocol === "https:" && literalFamily === 0
            ? { servername: hostname }
            : {}),
        }, (message) => {
          try {
            resolve(responseFrom(message, request.url, request.method));
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        reject(error);
        return;
      }
      outgoing.once("error", reject);
      outgoing.once("socket", (socket) => {
        const verifyPeer = () => {
          const address = socket.remoteAddress;
          if (
            !operatorAllowed &&
            (address === undefined || !globallyRoutable(address))
          ) {
            outgoing.destroy(new ResourceTargetError());
          }
        };
        if (socket.connecting) socket.once("connect", verifyPeer);
        else verifyPeer();
      });
      outgoing.end(body);
    });
  };
}
