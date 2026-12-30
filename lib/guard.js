// Stops UMP from being used to reach private machines (your router, other
// PCs on your wifi, cloud metadata servers). This attack is called SSRF.
import dns from 'node:dns';
import net from 'node:net';

const blockedV4 = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedV4.addSubnet(address, bits, 'ipv4');

// Public IPv6 all lives in 2000::/3. Inside it, block ranges that can wrap an
// IPv4 address (Teredo, 6to4) and the documentation range.
const publicV6 = new net.BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new net.BlockList();
blockedV6.addSubnet('2001::', 23, 'ipv6');
blockedV6.addSubnet('2001:db8::', 32, 'ipv6');
blockedV6.addSubnet('2002::', 16, 'ipv6');

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) return publicV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

export class BlockedAddressError extends Error {
  constructor(host) {
    super(`${host} is a private or local address`);
    this.code = 'UMP_BLOCKED';
  }
}

// Sockets never call lookup() for a raw IP, so check those up front.
export function assertHostAllowed(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bare) && !isPublicAddress(bare)) throw new BlockedAddressError(bare);
}

// Used as the socket's own lookup, so the address we check is exactly the
// address we connect to. Checking separately would allow DNS rebinding.
export function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, results) => {
    if (err) return callback(err);
    if (!results.length || results.some((r) => !isPublicAddress(r.address))) {
      return callback(new BlockedAddressError(hostname));
    }
    if (options.all) callback(null, results);
    else callback(null, results[0].address, results[0].family);
  });
}
