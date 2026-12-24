import { isIP } from 'node:net';

function ipv6Hextets(address: string): number[] | undefined {
  // WHATWG URL parsing canonicalizes IPv6, including dotted IPv4 suffixes.
  const host = URL.parse(`http://[${address.split('%')[0]}]`)?.hostname.slice(1, -1);
  if (host === undefined) return undefined;
  const [head = '', tail] = host.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array<string>(zeros).fill('0'), ...tailParts];
  return parts.length === 8 ? parts.map((part) => Number.parseInt(part, 16)) : undefined;
}

/** IPv4 address tunnelled inside an IPv6 one (mapped, compatible, NAT64 or 6to4). */
export function embeddedIPv4(address: string): string | undefined {
  const h = ipv6Hextets(address);
  if (!h) return undefined;
  const toIPv4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const zeroPrefix = h.slice(0, 5).every((x) => x === 0);
  if (zeroPrefix && (h[5] === 0xffff || h[5] === 0)) return toIPv4(h[6]!, h[7]!);
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return toIPv4(h[6]!, h[7]!);
  if (h[0] === 0x2002) return toIPv4(h[1]!, h[2]!);
  return undefined;
}

/**
 * The network a client address stands for when counting its requests: IPv6 providers give each customer a /64 at least,
 * so one client can use a new address for every request. IPv4 addresses, also those inside IPv6 ones, count one by one.
 */
export function clientNetwork(address: string): string {
  if (isIP(address) !== 6) return address;
  const hextets = ipv6Hextets(address);
  return embeddedIPv4(address) ?? (hextets ? `${hextets.slice(0, 4).map((part) => part.toString(16)).join(':')}::/64` : address);
}
