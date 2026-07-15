const DNS_HEADER_BYTES = 12;

function writeUint16(message: Uint8Array, offset: number, value: number): void {
  message[offset] = (value >>> 8) & 0xff;
  message[offset + 1] = value & 0xff;
}

function readUint16(message: Uint8Array, offset: number): number {
  return ((message[offset] ?? 0) << 8) | (message[offset + 1] ?? 0);
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function encodeName(name: string): Uint8Array {
  const bytes: number[] = [];
  for (const label of name.split(".")) {
    bytes.push(label.length);
    for (const character of label) {
      bytes.push(character.charCodeAt(0));
    }
  }
  bytes.push(0);
  return new Uint8Array(bytes);
}

export function makeEdnsOption(code: number, data: readonly number[]): Uint8Array {
  const option = new Uint8Array(4 + data.length);
  writeUint16(option, 0, code);
  writeUint16(option, 2, data.length);
  option.set(data, 4);
  return option;
}

export function makeDnsQuery(options?: {
  readonly name?: string;
  readonly type?: number;
  readonly ednsOptions?: readonly Uint8Array[];
  readonly dnssecOk?: boolean;
}): Uint8Array {
  const name = encodeName(options?.name ?? "example.com");
  const question = new Uint8Array(name.length + 4);
  question.set(name, 0);
  writeUint16(question, name.length, options?.type ?? 1);
  writeUint16(question, name.length + 2, 1);

  const ednsOptions = options?.ednsOptions;
  let opt = new Uint8Array(0);
  if (ednsOptions !== undefined) {
    const rdata = concatenate(ednsOptions);
    opt = new Uint8Array(11 + rdata.length);
    opt[0] = 0;
    writeUint16(opt, 1, 41);
    writeUint16(opt, 3, 1232);
    if (options?.dnssecOk === true) {
      opt[7] = 0x80;
    }
    writeUint16(opt, 9, rdata.length);
    opt.set(rdata, 11);
  }

  const query = new Uint8Array(DNS_HEADER_BYTES + question.length + opt.length);
  writeUint16(query, 0, 0x1234);
  writeUint16(query, 2, 0x0100);
  writeUint16(query, 4, 1);
  writeUint16(query, 10, opt.length === 0 ? 0 : 1);
  query.set(question, DNS_HEADER_BYTES);
  query.set(opt, DNS_HEADER_BYTES + question.length);
  return query;
}

function skipName(message: Uint8Array, start: number): number {
  let offset = start;
  while ((message[offset] ?? 0) !== 0) {
    const length = message[offset] ?? 0;
    if ((length & 0xc0) === 0xc0) {
      return offset + 2;
    }
    offset += 1 + length;
  }
  return offset + 1;
}

export function extractEdnsOptions(message: Uint8Array): Map<number, Uint8Array[]> {
  const questionEnd = skipName(message, DNS_HEADER_BYTES) + 4;
  if (readUint16(message, 10) === 0) {
    return new Map();
  }

  const fieldsStart = skipName(message, questionEnd);
  if (readUint16(message, fieldsStart) !== 41) {
    throw new Error("Expected an OPT record in test DNS message");
  }
  const rdataLength = readUint16(message, fieldsStart + 8);
  let offset = fieldsStart + 10;
  const end = offset + rdataLength;
  const options = new Map<number, Uint8Array[]>();

  while (offset < end) {
    const code = readUint16(message, offset);
    const length = readUint16(message, offset + 2);
    const values = options.get(code) ?? [];
    values.push(message.slice(offset + 4, offset + 4 + length));
    options.set(code, values);
    offset += 4 + length;
  }
  return options;
}

export function optDnssecOk(message: Uint8Array): boolean {
  const questionEnd = skipName(message, DNS_HEADER_BYTES) + 4;
  const fieldsStart = skipName(message, questionEnd);
  return ((message[fieldsStart + 6] ?? 0) & 0x80) !== 0;
}

export function makeDnsResponse(query: Uint8Array): Uint8Array {
  const response = query.slice();
  response[2] = (response[2] ?? 0) | 0x80;
  return response;
}

export function base64Url(message: Uint8Array): string {
  let binary = "";
  for (const byte of message) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
