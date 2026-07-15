import {
  DnsFormatError,
  isMatchingDnsResponse,
  MAX_DNS_QUERY_BYTES,
  rewriteQueryEcs,
} from "./dns";

const GOOGLE_DOH_ENDPOINT = "https://dns.google/dns-query";
const CLOUDFLARE_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DNS_MEDIA_TYPE = "application/dns-message";
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CUSTOM_DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5_000;

type UpstreamProvider = "google" | "cloudflare";
type EcsMode = "auto" | "off";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  ACCESS_TOKEN?: string;
  UPSTREAM_PROVIDER?: string;
  ECS_MODE?: string;
  ALLOW_DOH_GET?: string;
  CUSTOM_DOMAIN?: string;
  DOH_RATE_LIMITER?: RateLimiterBinding;
}

export type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface HandlerDependencies {
  fetcher?: Fetcher;
  upstreamTimeoutMs?: number;
}

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

interface RuntimeConfig {
  readonly provider: UpstreamProvider;
  readonly ecsMode: EcsMode;
  readonly allowDohGet: boolean;
  readonly customDomain: string | null;
  readonly endpoint: string;
}

function plainTextResponse(
  status: number,
  message: string,
  extraHeaders: HeadersInit = {},
): Response {
  return new Response(`${message}\n`, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const maximumLength = Math.max(actual.length, expected.length);
  let difference = actual.length ^ expected.length;

  for (let index = 0; index < maximumLength; index += 1) {
    difference |= (actual.charCodeAt(index) || 0) ^ (expected.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function loadRuntimeConfig(env: Env): RuntimeConfig | null {
  const provider = env.UPSTREAM_PROVIDER ?? "google";
  const ecsMode = env.ECS_MODE ?? "auto";
  const allowDohGet = env.ALLOW_DOH_GET ?? "false";
  const customDomain = (env.CUSTOM_DOMAIN ?? "").trim().toLowerCase();

  if (provider !== "google" && provider !== "cloudflare") {
    return null;
  }
  if (ecsMode !== "auto" && ecsMode !== "off") {
    return null;
  }
  if (allowDohGet !== "true" && allowDohGet !== "false") {
    return null;
  }
  if (customDomain !== "" && !CUSTOM_DOMAIN_PATTERN.test(customDomain)) {
    return null;
  }

  return {
    provider,
    ecsMode,
    allowDohGet: allowDohGet === "true",
    customDomain: customDomain === "" ? null : customDomain,
    endpoint: provider === "google" ? GOOGLE_DOH_ENDPOINT : CLOUDFLARE_DOH_ENDPOINT,
  };
}

function decodeBase64Url(value: string): Uint8Array {
  if (
    value.length === 0 ||
    value.length > Math.ceil((MAX_DNS_QUERY_BYTES * 4) / 3) + 4 ||
    !/^[A-Za-z0-9_-]+$/.test(value) ||
    value.length % 4 === 1
  ) {
    throw new RequestError(400, "Invalid DNS query encoding");
  }

  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");

  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new RequestError(400, "Invalid DNS query encoding");
  }

  if (binary.length > MAX_DNS_QUERY_BYTES) {
    throw new RequestError(413, "DNS query is too large");
  }
  const result = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    result[index] = binary.charCodeAt(index);
  }
  return result;
}

async function readDnsQuery(request: Request, url: URL): Promise<Uint8Array> {
  if (request.method === "GET") {
    const values = url.searchParams.getAll("dns");
    if (values.length !== 1) {
      throw new RequestError(400, "Exactly one dns query parameter is required");
    }
    return decodeBase64Url(values[0] ?? "");
  }

  if (request.method === "POST") {
    const contentType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== DNS_MEDIA_TYPE) {
      throw new RequestError(415, "Content-Type must be application/dns-message");
    }

    const declaredLength = request.headers.get("Content-Length");
    if (declaredLength !== null) {
      if (!/^[0-9]+$/.test(declaredLength)) {
        throw new RequestError(400, "Invalid Content-Length");
      }
      if (Number(declaredLength) > MAX_DNS_QUERY_BYTES) {
        throw new RequestError(413, "DNS query is too large");
      }
    }

    let body: ArrayBuffer;
    try {
      body = await request.arrayBuffer();
    } catch {
      throw new RequestError(400, "Unable to read DNS query");
    }
    if (body.byteLength > MAX_DNS_QUERY_BYTES) {
      throw new RequestError(413, "DNS query is too large");
    }
    return new Uint8Array(body);
  }

  throw new RequestError(405, "Only GET and POST are supported");
}

async function applyRateLimit(request: Request, env: Env): Promise<Response | null> {
  if (env.DOH_RATE_LIMITER === undefined) {
    return plainTextResponse(503, "Service is not configured");
  }

  const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
  try {
    const result = await env.DOH_RATE_LIMITER.limit({ key: clientIp });
    if (!result.success) {
      return plainTextResponse(429, "Rate limit exceeded", { "Retry-After": "60" });
    }
  } catch {
    return plainTextResponse(503, "Rate limiter is unavailable");
  }
  return null;
}

async function queryUpstream(
  query: Uint8Array,
  endpoint: string,
  fetcher: Fetcher,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // Workers only support redirect "follow" | "manual"; "error" throws TypeError at the edge.
    const upstream = await fetcher(endpoint, {
      method: "POST",
      headers: {
        Accept: DNS_MEDIA_TYPE,
        "Content-Type": DNS_MEDIA_TYPE,
      },
      body: new Uint8Array(query),
      redirect: "manual",
      signal: controller.signal,
    });

    // manual redirects surface as 3xx (not ok); never follow them for DoH.
    if (!upstream.ok) {
      return plainTextResponse(502, "Upstream DNS resolver returned an error");
    }

    const contentType = upstream.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== DNS_MEDIA_TYPE) {
      return plainTextResponse(502, "Upstream DNS resolver returned an invalid response");
    }

    const body = new Uint8Array(await upstream.arrayBuffer());
    if (!isMatchingDnsResponse(body, query)) {
      return plainTextResponse(502, "Upstream DNS resolver returned an invalid response");
    }

    return new Response(body, {
      status: 200,
      headers: {
        "Cache-Control": upstream.headers.get("Cache-Control") ?? "no-store",
        "CDN-Cache-Control": "no-store",
        "Content-Type": DNS_MEDIA_TYPE,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    if (controller.signal.aborted) {
      return plainTextResponse(504, "Upstream DNS resolver timed out");
    }
    return plainTextResponse(502, "Unable to reach upstream DNS resolver");
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleRequest(
  request: Request,
  env: Env,
  dependencies: HandlerDependencies = {},
): Promise<Response> {
  const accessToken = env.ACCESS_TOKEN;
  if (accessToken === undefined || !ACCESS_TOKEN_PATTERN.test(accessToken)) {
    return plainTextResponse(503, "Service is not configured");
  }

  const url = new URL(request.url);
  if (!constantTimeEqual(url.pathname, `/${accessToken}/dns-query`)) {
    return plainTextResponse(404, "Not found");
  }

  const config = loadRuntimeConfig(env);
  if (config === null) {
    return plainTextResponse(503, "Service is not configured");
  }
  if (config.customDomain !== null && url.hostname !== config.customDomain) {
    return plainTextResponse(404, "Not found");
  }

  const methodAllowed = request.method === "POST" || (request.method === "GET" && config.allowDohGet);
  if (!methodAllowed) {
    const allow = config.allowDohGet ? "GET, POST" : "POST";
    return plainTextResponse(405, "Request method is not enabled", { Allow: allow });
  }

  const rateLimitResponse = await applyRateLimit(request, env);
  if (rateLimitResponse !== null) {
    return rateLimitResponse;
  }

  let query: Uint8Array;
  try {
    query = await readDnsQuery(request, url);
    const ecsEnabled = config.provider === "google" && config.ecsMode === "auto";
    query = rewriteQueryEcs(query, request.headers.get("CF-Connecting-IP"), ecsEnabled);
    if (query.length > MAX_DNS_QUERY_BYTES) {
      throw new RequestError(413, "DNS query is too large after ECS processing");
    }
  } catch (error) {
    if (error instanceof RequestError) {
      return plainTextResponse(error.status, error.message);
    }
    if (error instanceof DnsFormatError) {
      return plainTextResponse(400, "Malformed DNS query");
    }
    return plainTextResponse(400, "Invalid DNS query");
  }

  const fetcher = dependencies.fetcher ?? ((input, init) => fetch(input, init));
  const timeoutMs = dependencies.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  return queryUpstream(query, config.endpoint, fetcher, timeoutMs);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
