import { isIP } from 'node:net';
import * as ipaddr from 'ipaddr.js';

export type IpRange = [ipaddr.IPv4 | ipaddr.IPv6, number];

export function parseTrustedProxy(entry: string): IpRange {
  const value = entry.trim();
  if (value.includes('/')) return ipaddr.parseCIDR(value);
  if (!isIP(value)) throw new Error('Invalid proxy IP address');
  const address = ipaddr.process(value);
  return [address, address.kind() === 'ipv4' ? 32 : 128];
}

export function isIpInRanges(ip: string, ranges: readonly IpRange[]): boolean {
  try {
    const address = ipaddr.parse(ip);
    return ranges.some(
      ([range, mask]) =>
        address.kind() === range.kind() && address.match(range, mask),
    );
  } catch {
    return false;
  }
}
