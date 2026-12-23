// -----------------------------------------------------------------------------
// The only place that talks to the network: one GET, with a timeout, a size
// cap and no redirect. The tests replace `fetch` with `setFetch()` and the
// name resolution with `setLookup()`.
//
// getText() talks to the radios, on the LAN. getImage() reads an artwork:
// from a radio, or from the internet when the user allowed it, in which case
// a name resolving to a local address is refused.
//
// The radios are single-threaded: `Connection: close` frees the radio as
// soon as it answered (afsapi does the same), so the UNDOK app or another
// controller is never kept waiting behind an idle keep-alive socket.
//
// The FSAPI URLs carry the PIN in their query string: an HttpError never
// contains the URL, the caller names the radio and the node itself.
// -----------------------------------------------------------------------------

import { lookup } from 'node:dns/promises';
import { hostOf, isImage, isPublicAddress } from './artwork.js';
import {
  HTTP_TIMEOUT,
  MAX_ARTWORK_BYTES,
  MAX_BYTES,
  STALL_AFTER,
  USER_AGENT,
} from './constants.js';

let fetchImpl = (...args) => globalThis.fetch(...args);

/** Replace the fetch implementation (tests only). Returns the previous one. */
export function setFetch(impl) {
  const previous = fetchImpl;
  fetchImpl = impl;
  return previous;
}

let lookupImpl = (host) => lookup(host, { all: true });

/** Replace the name resolution (tests only). Returns the previous one. */
export function setLookup(impl) {
  const previous = lookupImpl;
  lookupImpl = impl;
  return previous;
}

/**
 * A failed request. `code`: timeout, network, too_large, redirect, and for
 * an artwork address, http, not_image.
 */
export class HttpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
  }
}

async function readCapped(body, maxBytes) {
  if (!body) {
    return Buffer.alloc(0);
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError('too_large', `answer over ${Math.round(maxBytes / 1024)} KB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** GET `url`; resolves { status, bytes } for any HTTP status. Throws an HttpError. */
async function getBytes(url, { timeout, maxBytes, accept }) {
  const signal = AbortSignal.timeout(Math.max(1, timeout));
  try {
    const response = await fetchImpl(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: accept,
        Connection: 'close',
      },
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError('redirect', `HTTP ${response.status} redirect refused`);
    }
    return { status: response.status, bytes: await readCapped(response.body, maxBytes) };
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || signal.aborted) {
      throw new HttpError('timeout', `no answer within ${Math.round(timeout / 1000)} s`);
    }
    // The cause code only (ECONNREFUSED, EHOSTUNREACH...): undici's messages
    // can quote the address, and the address carries the PIN.
    const code = err?.cause?.code ?? err?.code;
    throw new HttpError('network', code ? `network error (${code})` : 'network error');
  }
}

const LATE = Symbol('late');

/** The result of `first`, or of `fallback` when it takes more than `ms`. */
async function unlessLate(first, ms, fallback) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, LATE);
  });
  try {
    const result = await Promise.race([first, late]);
    return result === LATE ? await fallback() : result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET `url`; resolves { status, text } for any HTTP status. Throws an HttpError.
 * An answer later than `stall` ms, by `onStall`: 'wait' for it, ask 'again'
 * on a second connection (a read only: the first request may still arrive),
 * or 'skip' it and resolve null (the caller checks the effect by itself).
 */
export async function getText(
  url,
  { timeout = HTTP_TIMEOUT, maxBytes = MAX_BYTES, stall = STALL_AFTER, onStall = 'wait' } = {},
) {
  const accept = 'text/xml, application/xml;q=0.9, */*;q=0.1';
  const first = getBytes(url, { timeout, maxBytes, accept });
  const onLate = {
    wait: () => first,
    skip: () => {
      first.catch(() => {});
      return null;
    },
    again: () =>
      Promise.any([first, getBytes(url, { timeout: timeout - stall, maxBytes, accept })]).catch(
        (err) => {
          throw err.errors[0];
        },
      ),
  }[onStall];
  const answer = await unlessLate(first, stall, onLate);
  if (!answer) {
    return null;
  }
  const { status, bytes } = answer;
  // The radios answer UTF-8; a stray byte becomes U+FFFD, as afsapi does.
  return { status, text: new TextDecoder('utf-8').decode(bytes) };
}

/**
 * Read an artwork -> its bytes (PNG, JPEG or WebP). `internet`: the address
 * is not a radio's, so its name must resolve to public addresses only.
 */
export async function getImage(url, { internet = true, timeout = HTTP_TIMEOUT } = {}) {
  if (internet) {
    const host = hostOf(new URL(url));
    let addresses;
    try {
      addresses = await lookupImpl(host);
    } catch (err) {
      throw new HttpError('network', `name not resolved (${err?.code ?? 'error'})`);
    }
    if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
      throw new HttpError('address', 'local address refused');
    }
  }
  const { status, bytes } = await getBytes(url, {
    timeout,
    maxBytes: MAX_ARTWORK_BYTES,
    accept: 'image/png, image/jpeg, image/webp',
  });
  if (status !== 200) {
    throw new HttpError('http', `HTTP ${status}`);
  }
  if (!isImage(bytes)) {
    throw new HttpError('not_image', 'not a PNG, JPEG or WebP image');
  }
  return bytes;
}
