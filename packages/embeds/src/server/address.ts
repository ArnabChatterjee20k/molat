import { isIP } from "node:net";

// Address blocks that must never be fetched: private, loopback, link-local (incl. cloud metadata),
// shared, reserved, documentation, benchmarking and multicast space.
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// Inside global unicast (2000::/3), the blocks that are not reachable on the public internet.
const BLOCKED_V6: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

function v6Bytes(ip: string): number[] {
  let text = ip.toLowerCase();
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted !== null) {
    tail.push(...dotted[1]!.split(".").map(Number));
    text = `${text.slice(0, -dotted[1]!.length)}0:0`;
  }
  const [head = "", rest] = text.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const left = groups(head);
  const right = rest === undefined ? [] : groups(rest);
  const words = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  const bytes = words.flatMap((word) => [word >> 8, word & 0xff]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

function inV4Block(ip: string, [base, bits]: readonly [string, number]): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((v4Number(ip) & mask) >>> 0) === ((v4Number(base) & mask) >>> 0);
}

function inV6Block(bytes: readonly number[], [base, bits]: readonly [string, number]): boolean {
  const prefix = v6Bytes(base);
  for (let bit = 0; bit < bits; bit++) {
    const index = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if (((bytes[index] ?? 0) & mask) !== ((prefix[index] ?? 0) & mask)) return false;
  }
  return true;
}

function isPublicV4(ip: string): boolean {
  return ip !== "255.255.255.255" && !BLOCKED_V4.some((block) => inV4Block(ip, block));
}

function embeddedV4(bytes: readonly number[], at: number): string {
  return bytes.slice(at, at + 4).join(".");
}

function isPublicV6(ip: string): boolean {
  const bytes = v6Bytes(ip);
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) reach the IPv4 address inside.
  if (inV6Block(bytes, ["::ffff:0:0", 96]) || inV6Block(bytes, ["64:ff9b::", 96])) return isPublicV4(embeddedV4(bytes, 12));
  // 6to4 (2002:aabb:ccdd::) reaches a.b.c.d through a relay.
  if (inV6Block(bytes, ["2002::", 16])) return isPublicV4(embeddedV4(bytes, 2));
  // Everything outside global unicast is local, multicast, IPv4-compatible or reserved.
  if (!inV6Block(bytes, ["2000::", 3])) return false;
  return !BLOCKED_V6.some((block) => inV6Block(bytes, block));
}

/**
 * True when an address is on the public internet and safe to fetch.
 * Covers IPv4 and IPv6, including IPv4-mapped, NAT64 and 6to4 forms of private IPv4 addresses.
 * Anything that isn't a plain IP address (zone ids, hostnames) is refused.
 */
export function isPublicAddress(address: string): boolean {
  const ip = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const version = isIP(ip);
  if (version === 4) return isPublicV4(ip);
  if (version === 6 && !ip.includes("%")) return isPublicV6(ip);
  return false;
}
