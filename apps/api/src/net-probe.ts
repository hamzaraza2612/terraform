// Network-policy canary. The orchestrator runs this in a throwaway container on the job network before it
// claims any run; if the policy is not in place, no customer code is started (fail closed).
// It proves the policy positively: scripts/runner-firewall.sh answers blocked traffic with ICMP
// "administratively prohibited" (EHOSTUNREACH), which an unfiltered network never produces for these
// targets (closed host port: ECONNREFUSED; unrouted private or metadata address: timeout).
//   node dist/net-probe.js <api-host> <api-port>      -> prints one JSON line, exit 0 when the policy holds
import { readFileSync } from 'node:fs';
import { connect, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';

export function tryConnect(host: string, port: number, ms = 2500): Promise<string> {
  return new Promise(res => {
    const s = connect({ host, port, timeout: ms });
    const done = (r: string) => { s.destroy(); res(r); };
    s.once('connect', () => done('open'));
    s.once('timeout', () => done('timeout'));
    s.once('error', (e: any) => done(e.code ?? 'error'));
  });
}

/** Default IPv4 gateway of this container (the Docker host side of the job network). */
export function gateway(): string | null {
  for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[1] === '00000000' && f[2]) { const h = f[2]; return [6, 4, 2, 0].map(i => parseInt(h.slice(i, i + 2), 16)).join('.'); }
  }
  return null;
}

/** IPv6 must not offer a way around the IPv4 rules: no global address and no default route. */
export function ipv6Exposure(): string[] {
  const out: string[] = [];
  try {
    for (const l of readFileSync('/proc/net/if_inet6', 'utf8').trim().split('\n').filter(Boolean)) {
      const f = l.split(/\s+/); if (f[3] === '00' && f[5] !== 'lo') out.push(`global IPv6 address on ${f[5]}`);
    }
  } catch { /* IPv6 disabled */ }
  try {
    for (const l of readFileSync('/proc/net/ipv6_route', 'utf8').trim().split('\n').filter(Boolean)) {
      const f = l.split(/\s+/); if (f[0] === '0'.repeat(32) && f[1] === '00' && f[9] !== 'lo') out.push(`IPv6 default route via ${f[9]}`);
    }
  } catch { /* IPv6 disabled */ }
  return out;
}

export const BLOCKED = [
  ['metadata', '169.254.169.254', 80], ['private-10', '10.255.255.1', 443], ['private-172', '172.16.255.1', 443],
  ['private-192', '192.168.255.1', 443], ['cgnat', '100.64.255.1', 443],
] as const;

/** failFast (used by the job agent): check the peer job first and stop at the first gap. */
export async function probe(apiHost: string, apiPort: number, peer?: string, opts: { failFast?: boolean } = {}) {
  const gw = gateway();
  const results: Record<string, string> = {};
  // The kernel rate-limits ICMP errors per destination, so probe one target at a time and retry a target
  // that timed out: with the policy, a retry gets the "prohibited" answer; without it, it times out again.
  const peerT: [string, string | null, number] = ['peer-job', peer && peer !== 'none' ? peer : null, 7070];
  const rest: [string, string | null, number][] = [...BLOCKED.map(([n, h, p]) => [n, h, p] as [string, string, number]), ['host', gw, 2375], ['api-other-port', apiHost, 22]];
  const targets = opts.failFast ? [peerT, ...rest] : [...rest.slice(0, -1), peerT, rest.at(-1)!];
  for (const [name, host, port] of targets) {
    let r = host ? 'timeout' : (name === 'peer-job' ? 'no-peer' : 'no-gateway');
    for (let i = 0; host && i < 4; i++) {
      r = await tryConnect(host, port, 1500);
      if (r !== 'timeout') break;
      await new Promise(res => setTimeout(res, 1100));
    }
    results[name] = r;
    if (opts.failFast && r !== 'EHOSTUNREACH') return { ok: false, results, problems: [`${name}: ${r} (expected blocked by policy)`] };
  }
  results.api = await tryConnect(apiHost, apiPort);
  const problems = [
    ...[...BLOCKED.map(b => b[0]), 'host', 'peer-job', 'api-other-port'].filter(k => results[k] !== 'EHOSTUNREACH').map(k => `${k}: ${results[k]} (expected blocked by policy)`),
    ...(await dnsWorks(apiHost) ? [] : [`dns: cannot resolve ${apiHost}`]),
    ...(results.api === 'open' ? [] : [`api: ${results.api} (jobs must reach the API)`]),
    ...ipv6Exposure(),
  ];
  return { ok: problems.length === 0, results, problems };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  probe(process.argv[2] ?? 'api', Number(process.argv[3] ?? 8080), process.argv[4]).then(r => { console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1); });
}

async function dnsWorks(host: string) { if (isIP(host)) return true; try { await lookup(host); return true; } catch { return false; } }
