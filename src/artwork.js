// -----------------------------------------------------------------------------
// The artwork of what a radio plays: which addresses may be read. Pure.
//
// The radio only gives an address (graphicUri), and the station chooses it.
// An image served by the radio itself is always fine. Anything else leaves
// the house: only when the user said so (`internet_artwork`), and never to
// another device of the local network - a station must not make Gladys knock
// on the router's door.
// -----------------------------------------------------------------------------

import { BlockList, isIP } from 'node:net';

// One list per family: Node matches an IPv4 address against the IPv6 rule of
// the mapped addresses too, and every IPv4 would be local.
const LOCAL4 = new BlockList();
const LOCAL6 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  LOCAL4.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96], // an IPv4 address in disguise
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) {
  LOCAL6.addSubnet(address, prefix, 'ipv6');
}

/** Is this IP address on the public internet? (false for anything else than an IP) */
export function isPublicAddress(address) {
  switch (isIP(address)) {
    case 4:
      return !LOCAL4.check(address, 'ipv4');
    case 6:
      return !LOCAL6.check(address, 'ipv6');
    default:
      return false;
  }
}

/** The host of a URL, an IPv6 address without its brackets. */
export const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, '');

/**
 * Where an artwork comes from: 'radio' (the radio serves it), 'internet', or
 * undefined when it may not be read at all. A name that resolves to a local
 * address is refused later, when it is resolved (src/http.js).
 */
export function artworkOrigin(address, radioHosts) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return undefined;
  }
  const host = hostOf(url);
  if (radioHosts.includes(host)) {
    return 'radio';
  }
  if (isIP(host)) {
    return isPublicAddress(host) ? 'internet' : undefined;
  }
  // "nas", "localhost", "box.lan": names of the house.
  return host.includes('.') && !/\.(local|lan|home|internal|localhost|home\.arpa)\.?$/i.test(host)
    ? 'internet'
    : undefined;
}

/** The first bytes of an image Gladys accepts: PNG, JPEG or WebP. */
export function isImage(bytes) {
  const ascii = (from, to) => bytes.subarray(from, to).toString('latin1');
  return (
    ascii(0, 8) === '\x89PNG\r\n\x1a\n' ||
    ascii(0, 3) === '\xff\xd8\xff' ||
    (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
  );
}
