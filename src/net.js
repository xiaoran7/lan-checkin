'use strict';

const os = require('node:os');

function normalizeIp(raw) {
  if (!raw) return '';
  let ip = String(raw).trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  return ip;
}

function ipToBigInt(ip) {
  ip = normalizeIp(ip);
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let value = 0n;
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const n = Number(part);
      if (n > 255) return null;
      value = (value << 8n) | BigInt(n);
    }
    return { value, bits: 32 };
  }
  if (ip.includes(':')) {
    let groups;
    if (ip.includes('::')) {
      const [head, tail] = ip.split('::');
      if (tail.includes('::')) return null;
      const headParts = head ? head.split(':') : [];
      const tailParts = tail ? tail.split(':') : [];
      const missing = 8 - headParts.length - tailParts.length;
      if (missing < 1) return null;
      groups = [...headParts, ...Array(missing).fill('0'), ...tailParts];
    } else {
      groups = ip.split(':');
    }
    if (groups.length !== 8) return null;
    let value = 0n;
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      value = (value << 16n) | BigInt(parseInt(g, 16));
    }
    return { value, bits: 128 };
  }
  return null;
}

function parseCidr(cidr) {
  const text = String(cidr).trim();
  const [ipPart, prefixPart, extra] = text.split('/');
  if (extra !== undefined || (prefixPart !== undefined && !/^\d+$/.test(prefixPart))) return null;
  if (require('node:net').isIP(ipPart) === 0) return null;
  const parsed = ipToBigInt(ipPart);
  if (!parsed) return null;
  const maxBits = parsed.bits;
  const prefix = prefixPart === undefined ? maxBits : Number(prefixPart);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return null;
  const hostBits = BigInt(maxBits - prefix);
  const network = (parsed.value >> hostBits) << hostBits;
  return { network, prefix, maxBits };
}

function isValidCidr(cidr) {
  return parseCidr(cidr) !== null;
}

function ipInCidr(ip, cidr) {
  const target = ipToBigInt(ip);
  const net = parseCidr(cidr);
  if (!target || !net || target.bits !== net.maxBits) return false;
  const hostBits = BigInt(net.maxBits - net.prefix);
  return (target.value >> hostBits) === (net.network >> hostBits);
}

function isIpAllowed(ip, cidrs) {
  return (cidrs || []).some((c) => ipInCidr(ip, c));
}

function getLocalNetworks() {
  const result = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' && item.family !== 4) continue;
      if (item.internal) continue;
      const prefix = maskToPrefix(item.netmask);
      const parsed = parseCidr(`${item.address}/${prefix}`);
      const base = [24, 16, 8, 0].map((s) => Number((parsed.network >> BigInt(s)) & 255n)).join('.');
      result.push({ name, address: item.address, cidr: `${base}/${prefix}` });
    }
  }
  return result;
}

function maskToPrefix(mask) {
  if (!mask) return 24;
  return mask.split('.').reduce((sum, part) => sum + (Number(part).toString(2).match(/1/g) || []).length, 0);
}

function todayStr(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function defaultAllowedCidrs() {
  const physical = getLocalNetworks().filter((n) => !/vEthernet|Tailscale|Loopback|Bluetooth/i.test(n.name));
  const cidrs = [...new Set(physical.map((n) => n.cidr))];
  cidrs.push('127.0.0.1/32');
  return cidrs;
}

module.exports = { normalizeIp, parseCidr, isValidCidr, ipInCidr, isIpAllowed, getLocalNetworks, defaultAllowedCidrs, maskToPrefix, todayStr };
