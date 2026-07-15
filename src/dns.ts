export const MAX_DNS_QUERY_BYTES = 4096;

const DNS_HEADER_BYTES = 12;
const EDNS_OPT_TYPE = 41;
const ECS_OPTION_CODE = 8;
const DEFAULT_EDNS_UDP_PAYLOAD_SIZE = 1232;

export class DnsFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsFormatError";
  }
}

interface OptLocation {
  readonly start: number;
  readonly rdataLengthOffset: number;
  readonly rdataStart: number;
  readonly rdataLength: number;
  readonly end: number;
}

interface QueryLayout {
  readonly additionalCount: number;
  readonly opt?: OptLocation;
}

function requireByte(message: Uint8Array, offset: number): number {
  const value = message[offset];
  if (value === undefined) {
    throw new DnsFormatError("DNS message is truncated");
  }
  return value;
}

function readUint16(message: Uint8Array, offset: number): number {
  return (requireByte(message, offset) << 8) | requireByte(message, offset + 1);
}

function writeUint16(message: Uint8Array, offset: number, value: number): void {
  message[offset] = (value >>> 8) & 0xff;
  message[offset + 1] = value & 0xff;
}

function skipDnsName(message: Uint8Array, initialOffset: number): number {
  let offset = initialOffset;
  let uncompressedLength = 0;

  while (true) {
    const labelLength = requireByte(message, offset);

    if ((labelLength & 0xc0) === 0xc0) {
      const pointerLow = requireByte(message, offset + 1);
      const pointer = ((labelLength & 0x3f) << 8) | pointerLow;
      if (pointer >= message.length) {
        throw new DnsFormatError("DNS compression pointer is out of bounds");
      }
      return offset + 2;
    }

    if ((labelLength & 0xc0) !== 0) {
      throw new DnsFormatError("Unsupported DNS label encoding");
    }

    offset += 1;
    uncompressedLength += 1;
    if (labelLength === 0) {
      return offset;
    }
    if (labelLength > 63 || offset + labelLength > message.length) {
      throw new DnsFormatError("DNS name is malformed or truncated");
    }

    offset += labelLength;
    uncompressedLength += labelLength;
    if (uncompressedLength > 255) {
      throw new DnsFormatError("DNS name exceeds 255 bytes");
    }
  }
}

function inspectQuery(message: Uint8Array): QueryLayout {
  if (message.length < DNS_HEADER_BYTES) {
    throw new DnsFormatError("DNS query is shorter than its header");
  }
  if (message.length > MAX_DNS_QUERY_BYTES) {
    throw new DnsFormatError("DNS query exceeds the configured limit");
  }

  const flags = readUint16(message, 2);
  const isResponse = (flags & 0x8000) !== 0;
  const opcode = (flags >>> 11) & 0x0f;
  const questionCount = readUint16(message, 4);
  const answerCount = readUint16(message, 6);
  const authorityCount = readUint16(message, 8);
  const additionalCount = readUint16(message, 10);

  if (isResponse || opcode !== 0) {
    throw new DnsFormatError("Only standard DNS queries are accepted");
  }
  if (questionCount !== 1 || answerCount !== 0 || authorityCount !== 0) {
    throw new DnsFormatError("Exactly one DNS question is required");
  }

  let offset = skipDnsName(message, DNS_HEADER_BYTES);
  if (offset + 4 > message.length) {
    throw new DnsFormatError("DNS question is truncated");
  }

  const queryType = readUint16(message, offset);
  const queryClass = readUint16(message, offset + 2);
  if (queryType === 0 || queryClass !== 1) {
    throw new DnsFormatError("Only Internet-class DNS questions are accepted");
  }
  offset += 4;

  let opt: OptLocation | undefined;
  for (let index = 0; index < additionalCount; index += 1) {
    const start = offset;
    const fieldsStart = skipDnsName(message, start);
    if (fieldsStart + 10 > message.length) {
      throw new DnsFormatError("DNS additional record is truncated");
    }

    const type = readUint16(message, fieldsStart);
    const rdataLengthOffset = fieldsStart + 8;
    const rdataLength = readUint16(message, rdataLengthOffset);
    const rdataStart = fieldsStart + 10;
    const end = rdataStart + rdataLength;
    if (end > message.length) {
      throw new DnsFormatError("DNS additional record data is truncated");
    }

    if (type === EDNS_OPT_TYPE) {
      if (opt !== undefined) {
        throw new DnsFormatError("Multiple EDNS OPT records are not accepted");
      }
      if (requireByte(message, start) !== 0) {
        throw new DnsFormatError("EDNS OPT owner name must be the root name");
      }
      opt = { start, rdataLengthOffset, rdataStart, rdataLength, end };
    } else {
      throw new DnsFormatError("Only EDNS additional records are accepted");
    }

    offset = end;
  }

  if (offset !== message.length) {
    throw new DnsFormatError("DNS query contains trailing bytes");
  }

  return opt === undefined ? { additionalCount } : { additionalCount, opt };
}

function parseIpv4(value: string): Uint8Array | null {
  const parts = value.split(".");
  if (parts.length !== 4) {
    return null;
  }

  const bytes = new Uint8Array(4);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined || !/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return null;
    }
    const parsed = Number(part);
    if (parsed > 255) {
      return null;
    }
    bytes[index] = parsed;
  }
  return bytes;
}

function parseIpv6(value: string): Uint8Array | null {
  let normalized = value.toLowerCase();
  if (normalized.includes("%")) {
    return null;
  }

  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) {
      return null;
    }
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (ipv4 === null) {
      return null;
    }
    const high = ((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0);
    const low = ((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0);
    normalized = `${normalized.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) {
    return null;
  }

  const parseHalf = (half: string): number[] | null => {
    if (half === "") {
      return [];
    }
    const groups = half.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) {
        return null;
      }
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };

  const left = parseHalf(halves[0] ?? "");
  const right = parseHalf(halves[1] ?? "");
  if (left === null || right === null) {
    return null;
  }

  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) {
      return null;
    }
    groups = left;
  } else {
    const zeroCount = 8 - left.length - right.length;
    if (zeroCount < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  }

  if (groups.length !== 8) {
    return null;
  }

  const bytes = new Uint8Array(16);
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index] ?? 0;
    bytes[index * 2] = (group >>> 8) & 0xff;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

/** Encodes a complete EDNS option (code, length, and ECS payload). */
export function encodeEcsOption(clientIp: string): Uint8Array | null {
  const ipv4 = parseIpv4(clientIp);
  const address = ipv4 ?? parseIpv6(clientIp);
  if (address === null) {
    return null;
  }

  const family = ipv4 === null ? 2 : 1;
  const sourcePrefixLength = family === 1 ? 24 : 56;
  const addressLength = Math.ceil(sourcePrefixLength / 8);
  const payloadLength = 4 + addressLength;
  const option = new Uint8Array(4 + payloadLength);

  writeUint16(option, 0, ECS_OPTION_CODE);
  writeUint16(option, 2, payloadLength);
  writeUint16(option, 4, family);
  option[6] = sourcePrefixLength;
  option[7] = 0;
  option.set(address.subarray(0, addressLength), 8);
  return option;
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function replaceOptOptions(
  message: Uint8Array,
  opt: OptLocation,
  ecsOption: Uint8Array | null,
): Uint8Array {
  const options: Uint8Array[] = [];
  let optionOffset = opt.rdataStart;
  const optionsEnd = opt.rdataStart + opt.rdataLength;

  while (optionOffset < optionsEnd) {
    if (optionOffset + 4 > optionsEnd) {
      throw new DnsFormatError("EDNS option header is truncated");
    }
    const code = readUint16(message, optionOffset);
    const length = readUint16(message, optionOffset + 2);
    const end = optionOffset + 4 + length;
    if (end > optionsEnd) {
      throw new DnsFormatError("EDNS option data is truncated");
    }
    if (code !== ECS_OPTION_CODE) {
      options.push(message.slice(optionOffset, end));
    }
    optionOffset = end;
  }

  if (ecsOption !== null) {
    options.push(ecsOption);
  }
  const replacement = concatenate(options);
  if (replacement.length > 0xffff) {
    throw new DnsFormatError("EDNS options exceed their wire-format limit");
  }

  const result = new Uint8Array(message.length - opt.rdataLength + replacement.length);
  result.set(message.subarray(0, opt.rdataLengthOffset), 0);
  writeUint16(result, opt.rdataLengthOffset, replacement.length);
  result.set(replacement, opt.rdataStart);
  result.set(message.subarray(opt.end), opt.rdataStart + replacement.length);
  return result;
}

function appendOptRecord(
  message: Uint8Array,
  additionalCount: number,
  ecsOption: Uint8Array,
): Uint8Array {
  if (additionalCount === 0xffff) {
    throw new DnsFormatError("DNS additional record count is exhausted");
  }

  const optRecordLength = 11 + ecsOption.length;
  const result = new Uint8Array(message.length + optRecordLength);
  result.set(message, 0);
  writeUint16(result, 10, additionalCount + 1);

  let offset = message.length;
  result[offset] = 0;
  offset += 1;
  writeUint16(result, offset, EDNS_OPT_TYPE);
  offset += 2;
  writeUint16(result, offset, DEFAULT_EDNS_UDP_PAYLOAD_SIZE);
  offset += 2;
  result.fill(0, offset, offset + 4);
  offset += 4;
  writeUint16(result, offset, ecsOption.length);
  offset += 2;
  result.set(ecsOption, offset);
  return result;
}

/**
 * Validates a DNS query and replaces any client-provided ECS option.
 * When ECS is disabled or the trusted client IP is unavailable, ECS is removed.
 */
export function rewriteQueryEcs(
  message: Uint8Array,
  clientIp: string | null,
  enabled: boolean,
): Uint8Array {
  const layout = inspectQuery(message);
  const ecsOption = enabled && clientIp !== null ? encodeEcsOption(clientIp) : null;

  if (layout.opt !== undefined) {
    return replaceOptOptions(message, layout.opt, ecsOption);
  }
  if (ecsOption !== null) {
    return appendOptRecord(message, layout.additionalCount, ecsOption);
  }
  return message.slice();
}

export function isMatchingDnsResponse(response: Uint8Array, query: Uint8Array): boolean {
  if (response.length < DNS_HEADER_BYTES || query.length < DNS_HEADER_BYTES) {
    return false;
  }
  const flags = readUint16(response, 2);
  return (
    (flags & 0x8000) !== 0 &&
    readUint16(response, 0) === readUint16(query, 0) &&
    readUint16(response, 4) === 1
  );
}
