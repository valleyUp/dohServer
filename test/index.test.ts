import { describe, expect, it, vi } from "vitest";

import {
  handleRequest,
  type Env,
  type Fetcher,
  type RateLimiterBinding,
} from "../src/index";
import {
  base64Url,
  extractEdnsOptions,
  makeDnsQuery,
  makeDnsResponse,
  makeEdnsOption,
} from "./helpers";

const ACCESS_TOKEN = "A".repeat(43);
const ENDPOINT = `https://doh.example/${ACCESS_TOKEN}/dns-query`;

function makeLimiter(success = true): RateLimiterBinding {
  return {
    limit: vi.fn(async () => ({ success })),
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ACCESS_TOKEN,
    UPSTREAM_PROVIDER: "google",
    ECS_MODE: "auto",
    ALLOW_DOH_GET: "false",
    CUSTOM_DOMAIN: "",
    DOH_RATE_LIMITER: makeLimiter(),
    ...overrides,
  };
}

function makePostRequest(query = makeDnsQuery(), endpoint = ENDPOINT): Request {
  return new Request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/dns-message" },
    body: query,
  });
}

function successfulFetcher(
  inspect?: (endpoint: string, init: RequestInit) => void | Promise<void>,
): Fetcher {
  return vi.fn(async (input, init) => {
    const endpoint = input.toString();
    const requestInit = init ?? {};
    await inspect?.(endpoint, requestInit);
    const query = new Uint8Array(await new Response(requestInit.body).arrayBuffer());
    return new Response(makeDnsResponse(query), {
      headers: {
        "Cache-Control": "max-age=60",
        "Content-Type": "application/dns-message",
      },
    });
  });
}

describe("private DoH endpoint", () => {
  it("fails closed when the access token is missing or invalid", async () => {
    const missingEnv = makeEnv();
    delete missingEnv.ACCESS_TOKEN;
    const missing = await handleRequest(new Request(ENDPOINT), missingEnv);
    const invalid = await handleRequest(new Request(ENDPOINT), makeEnv({ ACCESS_TOKEN: "short" }));

    expect(missing.status).toBe(503);
    expect(invalid.status).toBe(503);
  });

  it("hides invalid paths and tokens behind a 404", async () => {
    const response = await handleRequest(
      new Request("https://doh.example/wrong/dns-query"),
      makeEnv(),
    );

    expect(response.status).toBe(404);
  });

  it("uses an optional custom domain and otherwise accepts workers.dev", async () => {
    const workersEndpoint = `https://doh-server.account.workers.dev/${ACCESS_TOKEN}/dns-query`;
    const defaultResponse = await handleRequest(
      makePostRequest(makeDnsQuery(), workersEndpoint),
      makeEnv(),
      { fetcher: successfulFetcher() },
    );
    const customResponse = await handleRequest(
      makePostRequest(),
      makeEnv({ CUSTOM_DOMAIN: "DOH.EXAMPLE" }),
      { fetcher: successfulFetcher() },
    );
    const mismatchedFetcher = successfulFetcher();
    const mismatchedResponse = await handleRequest(
      makePostRequest(makeDnsQuery(), workersEndpoint),
      makeEnv({ CUSTOM_DOMAIN: "doh.example" }),
      { fetcher: mismatchedFetcher },
    );

    expect(defaultResponse.status).toBe(200);
    expect(customResponse.status).toBe(200);
    expect(mismatchedResponse.status).toBe(404);
    expect(mismatchedFetcher).not.toHaveBeenCalled();
  });

  it("fails closed for an invalid custom domain", async () => {
    const response = await handleRequest(
      makePostRequest(),
      makeEnv({ CUSTOM_DOMAIN: "https://doh.example/path" }),
    );

    expect(response.status).toBe(503);
  });

  it("accepts POST and sends anonymized ECS to Google", async () => {
    const query = makeDnsQuery();
    const inspect = vi.fn((endpoint: string, init: RequestInit) => {
      expect(endpoint).toBe("https://dns.google/dns-query");
      expect(init.method).toBe("POST");
      // Workers only allow "follow" | "manual"; "error" throws TypeError at the edge.
      expect(init.redirect).toBe("manual");
      expect(init.body).toBeInstanceOf(Uint8Array);
    });
    const fetcher = successfulFetcher(inspect);
    const response = await handleRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "203.0.113.42",
          "Content-Type": "application/dns-message",
        },
        body: query,
      }),
      makeEnv(),
      { fetcher },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/dns-message");
    expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(inspect).toHaveBeenCalledOnce();

    const call = vi.mocked(fetcher).mock.calls[0];
    const upstreamBody = new Uint8Array(await new Response(call?.[1]?.body).arrayBuffer());
    expect(Array.from(extractEdnsOptions(upstreamBody).get(8)?.[0] ?? [])).toEqual([
      0, 1, 24, 0, 203, 0, 113,
    ]);
  });

  it("disables GET by default without calling the limiter or upstream", async () => {
    const limiter = makeLimiter();
    const fetcher = successfulFetcher();
    const response = await handleRequest(
      new Request(`${ENDPOINT}?dns=${base64Url(makeDnsQuery())}`),
      makeEnv({ DOH_RATE_LIMITER: limiter }),
      { fetcher },
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect(limiter.limit).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts RFC 8484 GET requests only when explicitly enabled", async () => {
    const query = makeDnsQuery();
    const response = await handleRequest(
      new Request(`${ENDPOINT}?dns=${base64Url(query)}`, {
        headers: { "CF-Connecting-IP": "2001:4860:4860::8888" },
      }),
      makeEnv({ ALLOW_DOH_GET: "true" }),
      { fetcher: successfulFetcher() },
    );

    expect(response.status).toBe(200);
  });

  it("fails closed for an invalid GET policy", async () => {
    const response = await handleRequest(
      makePostRequest(),
      makeEnv({ ALLOW_DOH_GET: "sometimes" }),
    );

    expect(response.status).toBe(503);
  });

  it("switches to Cloudflare and strips client-provided ECS", async () => {
    const ecs = makeEdnsOption(8, [0, 1, 24, 0, 1, 2, 3]);
    const query = makeDnsQuery({ ednsOptions: [ecs] });
    const inspect = vi.fn(async (endpoint: string, init: RequestInit) => {
      expect(endpoint).toBe("https://cloudflare-dns.com/dns-query");
      const body = await new Response(init.body).arrayBuffer();
      expect(extractEdnsOptions(new Uint8Array(body)).has(8)).toBe(false);
    });

    const response = await handleRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "203.0.113.42",
          "Content-Type": "application/dns-message",
        },
        body: query,
      }),
      makeEnv({ UPSTREAM_PROVIDER: "cloudflare" }),
      { fetcher: successfulFetcher(inspect) },
    );

    expect(response.status).toBe(200);
    expect(inspect).toHaveBeenCalledOnce();
  });

  it("enforces method, media type, size, and DNS validation", async () => {
    const method = await handleRequest(
      new Request(ENDPOINT, { method: "PUT" }),
      makeEnv(),
    );
    expect(method.status).toBe(405);
    expect(method.headers.get("Allow")).toBe("POST");

    const mediaType = await handleRequest(
      new Request(ENDPOINT, { method: "POST", body: makeDnsQuery() }),
      makeEnv(),
    );
    expect(mediaType.status).toBe(415);

    const tooLarge = await handleRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Length": "4097",
          "Content-Type": "application/dns-message",
        },
        body: new Uint8Array(1),
      }),
      makeEnv(),
    );
    expect(tooLarge.status).toBe(413);

    const malformed = await handleRequest(
      new Request(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/dns-message" },
        body: new Uint8Array(12),
      }),
      makeEnv(),
    );
    expect(malformed.status).toBe(400);
  });

  it("returns 429 without calling upstream when the limit is exceeded", async () => {
    const fetcher = successfulFetcher();
    const response = await handleRequest(
      makePostRequest(),
      makeEnv({ DOH_RATE_LIMITER: makeLimiter(false) }),
      { fetcher },
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects upstream errors, wrong media types, and mismatched responses", async () => {
    const request = () => makePostRequest();

    const upstreamError = await handleRequest(request(), makeEnv(), {
      fetcher: vi.fn(async () => new Response(null, { status: 503 })),
    });
    expect(upstreamError.status).toBe(502);

    const redirect = await handleRequest(request(), makeEnv(), {
      fetcher: vi.fn(async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/dns-query" },
        }),
      ),
    });
    expect(redirect.status).toBe(502);

    const wrongMedia = await handleRequest(request(), makeEnv(), {
      fetcher: vi.fn(async () => new Response(new Uint8Array(12), { status: 200 })),
    });
    expect(wrongMedia.status).toBe(502);

    const mismatched = await handleRequest(request(), makeEnv(), {
      fetcher: vi.fn(async () => {
        const response = makeDnsResponse(makeDnsQuery());
        response[1] = 0x35;
        return new Response(response, { headers: { "Content-Type": "application/dns-message" } });
      }),
    });
    expect(mismatched.status).toBe(502);
  });

  it("returns 504 when the upstream request times out", async () => {
    const fetcher: Fetcher = vi.fn(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );

    const response = await handleRequest(
      makePostRequest(),
      makeEnv(),
      { fetcher, upstreamTimeoutMs: 1 },
    );
    expect(response.status).toBe(504);
  });
});
