// Reads an OpenTofu saved plan file on the server, without running OpenTofu or any provider.
// The runner executes customer code, so its own description of a plan cannot be trusted. Approvers
// see what this module extracts from the exact bytes that will be applied: every resource address
// with its action, and the state (lineage + serial) the plan was made against.
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

export type Action = 'create' | 'update' | 'delete' | 'replace' | 'forget';
export interface PlanChange { address: string; action: Action }
export interface PlanInfo {
  sha256: string;
  changes: PlanChange[];                 // every change that affects real infrastructure or state
  counts: { create: number; update: number; replace: number; delete: number; forget: number };
  prior: { lineage: string; serial: number };
  errored: boolean;
}

// Everything below treats the plan file as hostile input: any surprise is an error, and an error means the
// plan cannot be approved (storePlan fails the run). Nothing is guessed or skipped.
export class PlanFileError extends Error {}
const bad = (m: string): never => { throw new PlanFileError(m); };

export const LIMITS = { file: 25 * 1024 * 1024, entries: 20_000, entry: 64 * 1024 * 1024, total: 256 * 1024 * 1024, ratio: 200, name: 1024 };
const PLAN_FORMAT_VERSION = 3;            // planfile.proto Plan.version written by OpenTofu 1.x

/** Strict ZIP reader: validates the whole central directory, inflates only the entries asked for. */
export function readZip(buf: Buffer, want: string[] = ['tfplan', 'tfstate']): Map<string, Buffer> {
  if (buf.length < 22 || buf.length > LIMITS.file) bad('plan file has an impossible size');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) bad('not a zip file');
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) bad('multi-disk zip');
  const onDisk = buf.readUInt16LE(eocd + 8), count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (onDisk !== count || count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) bad('zip64 or inconsistent directory');
  if (count === 0 || count > LIMITS.entries) bad('wrong number of zip entries');
  if (cdOff + cdSize > eocd) bad('zip directory out of bounds');
  const out = new Map<string, Buffer>(), seen = new Set<string>();
  let p = cdOff, total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cdOff + cdSize || buf.readUInt32LE(p) !== 0x02014b50) bad('bad zip directory entry');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    if (p + 46 + nlen + xlen + clen > cdOff + cdSize) bad('zip directory entry out of bounds');
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;
    if (!name || nlen > LIMITS.name || name.includes('\0') || seen.has(name)) bad('bad or duplicate zip entry name');
    seen.add(name);
    if (flags & 0x1) bad('encrypted zip entry');
    if (method !== 0 && method !== 8) bad('unsupported zip compression');
    if (csize === 0xffffffff || usize === 0xffffffff || usize > LIMITS.entry) bad('zip entry too large');
    if (method === 0 && csize !== usize) bad('stored zip entry with mismatched sizes');
    if (usize > LIMITS.ratio * csize + 1024 * 1024) bad('zip entry compression ratio too high');
    total += usize; if (total > LIMITS.total) bad('plan too large when unpacked');
    if (lho + 30 > cdOff || buf.readUInt32LE(lho) !== 0x04034b50) bad('bad zip local header');
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > cdOff) bad('zip entry data out of bounds');
    if (!want.includes(name)) continue;
    const raw = buf.subarray(start, start + csize);
    let data: Buffer;
    try { data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: usize }); }
    catch { return bad(`zip entry ${name} does not decompress`); }
    if (data.length !== usize) bad(`zip entry ${name} has the wrong size`);
    out.set(name, data);
  }
  if (p !== cdOff + cdSize) bad('zip directory has trailing data');
  return out;
}

// ---- protobuf wire format, strict
type Field = { n: number; wt: number; v: number | Buffer };
function* fields(b: Buffer): Generator<Field> {
  let i = 0;
  const varint = () => {
    let r = 0;
    for (let k = 0; k < 10; k++) {
      if (i >= b.length) bad('truncated protobuf varint');
      const x = b[i++]; r += (x & 0x7f) * 2 ** (7 * k);
      if (!(x & 0x80)) { if (r > Number.MAX_SAFE_INTEGER) bad('protobuf varint too large'); return r; }
    }
    return bad('protobuf varint too long');
  };
  while (i < b.length) {
    const key = varint(), n = Math.floor(key / 8), wt = key % 8;
    if (n === 0) bad('protobuf field number 0');
    if (wt === 0) yield { n, wt, v: varint() };
    else if (wt === 2) { const len = varint(); if (len > b.length - i) bad('protobuf length out of bounds'); yield { n, wt, v: b.subarray(i, i + len) }; i += len; }
    else if (wt === 1) { if (i + 8 > b.length) bad('truncated protobuf fixed64'); i += 8; }
    else if (wt === 5) { if (i + 4 > b.length) bad('truncated protobuf fixed32'); i += 4; }
    else bad(`unsupported protobuf wire type ${wt}`);
  }
}
// planfile.proto: Plan.version = 1, resource_changes = 3, errored = 20; ResourceInstanceChange.addr = 13,
// deposed_key = 7, change = 9; Change.action = 1 with NOOP 0, CREATE 1, READ 2, UPDATE 3, DELETE 5,
// DELETE_THEN_CREATE 6, CREATE_THEN_DELETE 7, FORGET 8. Any other action value is refused.
const ACTIONS: Record<number, Action | 'no-op' | 'read'> = { 0: 'no-op', 1: 'create', 2: 'read', 3: 'update', 5: 'delete', 6: 'replace', 7: 'replace', 8: 'forget' };

export function parsePlanProto(tfplan: Buffer): { changes: PlanChange[]; errored: boolean } {
  const changes: PlanChange[] = []; let errored = false, version: number | null = null;
  for (const f of fields(tfplan)) {
    if (f.n === 1) { if (f.wt !== 0) bad('bad plan version field'); version = f.v as number; }
    if (f.n === 20) { if (f.wt !== 0) bad('bad errored field'); errored = f.v !== 0; }
    if (f.n !== 3) continue;
    if (f.wt !== 2) bad('bad resource change field');
    let address: string | null = null, deposed = '', action: number | null = null, sawChange = false;
    for (const g of fields(f.v as Buffer)) {
      if (g.n === 13) { if (g.wt !== 2) bad('bad address field'); address = (g.v as Buffer).toString('utf8'); }
      if (g.n === 7) { if (g.wt !== 2) bad('bad deposed key field'); deposed = (g.v as Buffer).toString('utf8'); }
      if (g.n === 9) {
        if (g.wt !== 2 || sawChange) bad('bad or repeated change field');
        sawChange = true; action = 0;                    // proto3: an absent action is NOOP
        for (const h of fields(g.v as Buffer)) if (h.n === 1) { if (h.wt !== 0) bad('bad action field'); action = h.v as number; }
      }
    }
    if (!address || !/^[\x20-\x7e]+$/.test(address) || address.length > 1024) bad('resource change without a valid address');
    if (!sawChange || action === null) bad(`resource change ${address} has no change`);
    const a = ACTIONS[action!];
    if (!a) bad(`resource change ${address} has an unsupported action (${action})`);
    if (a === 'no-op' || a === 'read') continue;
    changes.push({ address: deposed ? `${address} (deposed ${deposed})` : address!, action: a as Action });
  }
  if (version !== PLAN_FORMAT_VERSION) bad(`unsupported plan format version ${version ?? 'missing'}`);
  return { changes, errored };
}

/** OpenTofu plan encryption (pbkdf2 key provider + aes_gcm), as generated by Bunyaad's code. */
export function decryptTofuPlan(buf: Buffer, passphrase: string): Buffer {
  let env: any;
  try { env = JSON.parse(buf.toString('utf8')); } catch { return bad('encrypted envelope is not JSON'); }
  const meta = env?.meta ?? {};
  const k = Object.keys(meta).find(x => x.startsWith('key_provider.pbkdf2'));
  if (!k || typeof env.encrypted_data !== 'string') bad('encrypted plan without a pbkdf2 key provider');
  let m: any;
  try { m = JSON.parse(Buffer.from(meta[k!], 'base64').toString('utf8')); } catch { return bad('bad key provider metadata'); }
  if (!['sha256', 'sha512'].includes(m.hash_function) || ![16, 24, 32].includes(m.key_length) || !(m.iterations >= 1 && m.iterations <= 10_000_000) || typeof m.salt !== 'string')
    bad('unsupported key derivation parameters');
  if (!passphrase) bad('no passphrase for an encrypted plan');
  const key = pbkdf2Sync(passphrase, Buffer.from(m.salt, 'base64'), m.iterations, m.key_length, m.hash_function);
  const data = Buffer.from(env.encrypted_data, 'base64');
  if (data.length < 12 + 16) bad('encrypted data too short');
  const nonce = data.subarray(0, 12), tag = data.subarray(data.length - 16), body = data.subarray(12, data.length - 16);
  try {
    const d = createDecipheriv(`aes-${key.length * 8}-gcm` as any, key, nonce);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]);
  } catch { return bad('plan could not be decrypted (wrong passphrase or tampered data)'); }
}

export function isEncryptedPlan(buf: Buffer) { return buf.length > 0 && buf[0] === 0x7b; /* '{' : JSON envelope */ }

/** Everything an approver needs, read from the exact plan bytes. Throws PlanFileError on anything doubtful. */
export function inspectPlan(buf: Buffer, passphrase?: string): PlanInfo {
  if (buf.length > LIMITS.file) bad('plan file too large');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const zip = readZip(isEncryptedPlan(buf) ? decryptTofuPlan(buf, passphrase ?? '') : buf);
  const tfplan = zip.get('tfplan') ?? bad('plan file has no tfplan entry');
  const { changes, errored } = parsePlanProto(tfplan);
  const st = zip.get('tfstate') ?? bad('plan file has no prior state');
  let s: any;
  try {
    s = JSON.parse(st.toString('utf8'));
    if (s && typeof s.encrypted_data === 'string') s = JSON.parse(decryptTofuPlan(st, passphrase ?? '').toString('utf8'));
  } catch (e) { if (e instanceof PlanFileError) throw e; bad('prior state is not readable'); }
  if (!s || typeof s.lineage !== 'string' || !Number.isInteger(s.serial) || s.serial < 0) bad('prior state has no lineage/serial');
  if (s.lineage === '' && s.serial !== 0) bad('prior state has a serial but no lineage');
  const counts = { create: 0, update: 0, replace: 0, delete: 0, forget: 0 };
  for (const c of changes) counts[c.action]++;
  if (Object.values(counts).reduce((a, b) => a + b, 0) !== changes.length) bad('plan summary does not add up');
  return { sha256, changes, counts, prior: { lineage: s.lineage, serial: s.serial }, errored };
}

// ---- plain-language warnings for reviewers
const DATA = /(_db_|_database|_rds_|rds_cluster|_sql_|_bucket|_volume|_disk|_ebs|efs_|_file_system|storage_account|_table|dynamodb|_redis|elasticache|_cache|_queue|_topic|_key_vault|_kms|_secret|_snapshot|_backup|_registry|_repository)/i;
const SECURITY = /(security_group|firewall|network_security|_nsg|iam_|_role|_policy|_acl|_ingress|_egress|_rule|_key\b|_kms|_secret|_certificate|_public_access|_bucket_policy)/i;

export function planWarnings(changes: PlanChange[], envName: string) {
  const w: { level: 'high' | 'medium'; text: string; address?: string }[] = [];
  for (const c of changes) {
    const type = c.address.replace(/^(module\.[^.]+\.)+/, '').split('.')[0] ?? '';
    if ((c.action === 'delete' || c.action === 'replace') && DATA.test(`_${type}_`))
      w.push({ level: 'high', address: c.address, text: `${c.address} is ${c.action === 'delete' ? 'deleted' : 'replaced'}: data it holds can be lost unless it is backed up` });
    else if (c.action === 'replace')
      w.push({ level: 'medium', address: c.address, text: `${c.address} is replaced (destroyed and recreated): expect downtime for whatever uses it` });
    else if (c.action === 'forget')
      w.push({ level: 'medium', address: c.address, text: `${c.address} is removed from Bunyaad's state but keeps running in the cloud` });
    else if (c.action === 'delete')
      w.push({ level: envName === 'prod' ? 'high' : 'medium', address: c.address, text: `${c.address} is destroyed` });
    if (SECURITY.test(`_${type}_`) && c.action !== 'create')
      w.push({ level: 'medium', address: c.address, text: `${c.address} changes access rules: review who can reach what` });
  }
  return w;
}
