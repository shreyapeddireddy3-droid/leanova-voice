// Fetches public web pages only.
// Every hop (including each redirect) is re-checked, every resolved address must be public,
// and the connection uses the address that was checked, so DNS cannot change it in between.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import zlib from 'node:zlib';

const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(a, p, 'ipv6');

// ::ffff:7f00:1 and ::ffff:127.0.0.1 are IPv4 addresses written as IPv6
function mappedV4(ip) {
  const m = ip.toLowerCase().match(/^(?:0{0,4}:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/) ;
  if (m) return m[1];
  const h = ip.toLowerCase().match(/^(?:0{0,4}:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (h) { const a = parseInt(h[1], 16), b = parseInt(h[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  return null;
}
export function isPublicAddress(ip) {
  ip = String(ip).replace(/^\[|\]$/g, '');
  const v4 = net.isIPv4(ip) ? ip : mappedV4(ip);
  if (v4) return !blocked.check(v4, 'ipv4');
  if (net.isIPv6(ip)) return !blocked.check(ip, 'ipv6');
  return false;
}

// Test hook: lets the test suite serve one fixture host from this machine. Only when NODE_ENV=test.
const TEST_HOST = process.env.NODE_ENV === 'test' ? process.env.LV_TEST_SITE_HOST || '' : '';

export class BlockedAddressError extends Error {
  constructor(msg = 'That website address is not allowed.') { super(msg); this.code = 'BLOCKED'; }
}

function checkedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  if (TEST_HOST && hostname === TEST_HOST) {
    return options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
  }
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some(a => !isPublicAddress(a.address))) return cb(new BlockedAddressError());
    options.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
  });
}

// checks the parts of a URL that do not need DNS
export function checkUrl(raw) {
  let u;
  try { u = raw instanceof URL ? raw : new URL(raw); } catch { throw new Error('That website address does not look right.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Website must start with http or https.');
  if (u.username || u.password) throw new BlockedAddressError();
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const isTest = TEST_HOST && host === TEST_HOST;
  if (u.port && !['80', '443'].includes(u.port) && !isTest) throw new BlockedAddressError('Please use the normal website address (no port number).');
  if (net.isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError();
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new BlockedAddressError();
  return u;
}

// resolves the host and confirms every address is public
export function resolvePublic(hostname, timeoutMs = 5000) {
  hostname = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) return isPublicAddress(hostname) ? Promise.resolve() : Promise.reject(new BlockedAddressError());
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Could not find that website.')), timeoutMs);
    checkedLookup(hostname, { all: true }, err => {
      clearTimeout(t);
      if (!err) return resolve();
      reject(err instanceof BlockedAddressError ? err : new Error('Could not find that website.'));
    });
  });
}

function requestOnce(u, { timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET', lookup: checkedLookup, timeout: timeoutMs,
      headers: { 'User-Agent': 'LeanovaVoiceBot/1.0 (+website reader)', Accept: 'text/html', 'Accept-Encoding': 'gzip, deflate, br' },
    }, res => resolve(res));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function readBody(res, maxBytes, deadline) {
  return new Promise(resolve => {
    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
    let stream = res;
    if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
    else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
    else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
    const parts = []; let size = 0, done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); res.destroy(); resolve(Buffer.concat(parts).toString('utf8')); };
    const t = setTimeout(finish, Math.max(0, deadline - Date.now()));
    stream.on('data', b => { parts.push(b); size += b.length; if (size >= maxBytes) finish(); }); // stop at the size limit (also limits decompression)
    stream.on('end', finish); stream.on('error', finish); res.on('error', finish);
  });
}

// Returns { url, html } for an HTML page, or null. Never throws for network problems.
// Throws BlockedAddressError when a hop points somewhere that is not allowed.
export async function fetchPage(raw, { timeoutMs = 8000, maxBytes = 1_500_000, maxRedirects = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let u = checkUrl(raw);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res;
    try { res = await requestOnce(u, { timeoutMs: Math.max(1000, deadline - Date.now()) }); }
    catch (e) { if (e instanceof BlockedAddressError || e.code === 'BLOCKED') throw new BlockedAddressError(); return null; }
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      u = checkUrl(new URL(res.headers.location, u)); // the next hop is checked again, including its DNS
      continue;
    }
    if (res.statusCode < 200 || res.statusCode >= 300 || !String(res.headers['content-type'] || '').includes('text/html')) { res.resume(); return null; }
    const html = await readBody(res, maxBytes, deadline);
    return { url: u.href, html };
  }
  return null;
}
