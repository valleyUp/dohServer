import { describe, expect, it } from "vitest";

import {
  DnsFormatError,
  encodeEcsOption,
  isMatchingDnsResponse,
  rewriteQueryEcs,
} from "../src/dns";
import {
  extractEdnsOptions,
  makeDnsQuery,
  makeDnsResponse,
  makeEdnsOption,
  optDnssecOk,
} from "./helpers";

describe("encodeEcsOption", () => {
  it("anonymizes IPv4 addresses to /24", () => {
    expect(Array.from(encodeEcsOption("203.0.113.42") ?? [])).toEqual([
      0, 8, 0, 7, 0, 1, 24, 0, 203, 0, 113,
    ]);
  });

  it("anonymizes compressed IPv6 addresses to /56", () => {
    expect(Array.from(encodeEcsOption("2001:4860:4860::8888") ?? [])).toEqual([
      0, 8, 0, 11, 0, 2, 56, 0, 0x20, 0x01, 0x48, 0x60, 0x48, 0x60, 0x00,
    ]);
  });

  it("rejects malformed addresses", () => {
    expect(encodeEcsOption("203.0.113.999")).toBeNull();
    expect(encodeEcsOption("2001:::1")).toBeNull();
  });
});

describe("rewriteQueryEcs", () => {
  it("adds an OPT record when a query does not have one", () => {
    const result = rewriteQueryEcs(makeDnsQuery(), "198.51.100.27", true);
    const ecs = extractEdnsOptions(result).get(8)?.[0];

    expect(Array.from(ecs ?? [])).toEqual([0, 1, 24, 0, 198, 51, 100]);
    expect(((result[10] ?? 0) << 8) | (result[11] ?? 0)).toBe(1);
  });

  it("replaces spoofed ECS while preserving other options and the DO bit", () => {
    const padding = makeEdnsOption(12, [0xaa, 0xbb]);
    const spoofedEcs = makeEdnsOption(8, [0, 1, 32, 0, 1, 2, 3, 4]);
    const query = makeDnsQuery({ ednsOptions: [spoofedEcs, padding], dnssecOk: true });

    const result = rewriteQueryEcs(query, "192.0.2.99", true);
    const options = extractEdnsOptions(result);

    expect(Array.from(options.get(8)?.[0] ?? [])).toEqual([0, 1, 24, 0, 192, 0, 2]);
    expect(Array.from(options.get(12)?.[0] ?? [])).toEqual([0xaa, 0xbb]);
    expect(options.get(8)).toHaveLength(1);
    expect(optDnssecOk(result)).toBe(true);
  });

  it("strips ECS when disabled or when the trusted address is invalid", () => {
    const ecs = makeEdnsOption(8, [0, 1, 24, 0, 10, 20, 30]);
    const query = makeDnsQuery({ ednsOptions: [ecs] });

    expect(extractEdnsOptions(rewriteQueryEcs(query, "203.0.113.1", false)).has(8)).toBe(false);
    expect(extractEdnsOptions(rewriteQueryEcs(query, "not-an-ip", true)).has(8)).toBe(false);
  });

  it("rejects malformed DNS and EDNS wire data", () => {
    expect(() => rewriteQueryEcs(new Uint8Array(11), null, false)).toThrow(DnsFormatError);

    const twoQuestions = makeDnsQuery();
    twoQuestions[5] = 2;
    expect(() => rewriteQueryEcs(twoQuestions, null, false)).toThrow(DnsFormatError);

    const trailing = new Uint8Array([...makeDnsQuery(), 0]);
    expect(() => rewriteQueryEcs(trailing, null, false)).toThrow(DnsFormatError);

    const malformedOption = makeEdnsOption(12, [1]);
    const malformedEdns = makeDnsQuery({ ednsOptions: [malformedOption] });
    malformedEdns[malformedEdns.length - 2] = 0;
    malformedEdns[malformedEdns.length - 1] = 10;
    expect(() => rewriteQueryEcs(malformedEdns, null, false)).toThrow(DnsFormatError);
  });
});

describe("isMatchingDnsResponse", () => {
  it("accepts only responses with the matching transaction ID", () => {
    const query = makeDnsQuery();
    const response = makeDnsResponse(query);

    expect(isMatchingDnsResponse(response, query)).toBe(true);
    response[1] = 0x35;
    expect(isMatchingDnsResponse(response, query)).toBe(false);
    expect(isMatchingDnsResponse(query, query)).toBe(false);
  });
});
