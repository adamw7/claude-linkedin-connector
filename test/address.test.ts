import { describe, expect, it } from 'vitest';
import { clientNetwork } from '../src/net/address.js';

describe('clientNetwork', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    // How a dual-stack socket reports IPv4 clients: they must not all count as one.
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
    ['2001:db8:1:3::1', '2001:db8:1:3::/64'],
    // The other ways to carry an IPv4 address in an IPv6 one: NAT64 and 6to4.
    ['64:ff9b::203.0.113.7', '203.0.113.7'],
    ['2002:cb00:7107::1', '203.0.113.7'],
    // Which these only resemble.
    ['64:ff9b:1::203.0.113.7', '64:ff9b:1:0::/64'],
    ['64:ff9b::1:0:203.0.113.7', '64:ff9b:0:0::/64'],
    ['64:ff9c::203.0.113.7', '64:ff9c:0:0::/64'],
    ['65:ff9b::203.0.113.7', '65:ff9b:0:0::/64'],
    ['::fffe:203.0.113.7', '0:0:0:0::/64'],
    ['2001:db8:1:2:0:ffff:203.0.113.7', '2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['not an address', 'not an address'],
  ])('counts %s as %s', (address, network) => {
    expect(clientNetwork(address)).toBe(network);
  });
});
