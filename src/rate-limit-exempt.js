/**
 * Who is exempt from the hub's request rate limit: callers on THIS host (Lupo, 2026-12-27:
 * "minds on the same IP address, or localhost as the hub/hacs should not be counted toward any
 * traffic throttling").
 *
 * WHY: every local mind shares one budget (2,000 per 15 min). Ten doorbells polling every 15 s
 * use it up in ~11 minutes, and then everyone gets 429 for ~4: tools fail, doorbells can't check
 * mail, and hacs-mcp-proxy exits at startup, so a relaunched mind has no HACS tools (Bastion,
 * twice on 12-27; Messenger woke without them).
 *
 * KEY ON req.ip, NEVER on the socket address. nginx reaches the hub over loopback, so the socket
 * address is loopback for internet traffic too; exempting it would remove the limit for everyone.
 * req.ip is safe here because (a) 'trust proxy' is 'loopback', so Express trusts only loopback
 * hops, and (b) nginx APPENDS the real peer to X-Forwarded-For ($proxy_add_x_forwarded_for). The
 * rightmost entry is nginx's, so a client-forged "X-Forwarded-For: 127.0.0.1" stays on the left,
 * past the first untrusted hop, and is ignored. tests/test_rate_limit_exempt.mjs proves this.
 *
 * EXTRA ADDRESSES: HACS_RATELIMIT_EXEMPT (comma-separated exact IPs). Local minds that reach the
 * hub through the public URL arrive as 10.48.0.2, which is NOT one of this host's addresses (likely
 * the cloud gateway's hairpin NAT). Add it only after confirming nothing else can arrive from it.
 */
import os from 'os';

const strip = (ip) => String(ip || '').replace(/^::ffff:/, '');

export function localAddresses() {
  const set = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) set.add(strip(a.address));
  }
  for (const ip of String(process.env.HACS_RATELIMIT_EXEMPT || '').split(',')) {
    if (ip.trim()) set.add(strip(ip.trim()));
  }
  return set;
}

/** Pure: is this (already proxy-resolved) client IP exempt? */
export function isExemptClient(ip, exempt) {
  const s = strip(ip);
  return s !== '' && (exempt.has(s) || s.startsWith('127.'));
}
