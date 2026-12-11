'use strict';

/**
 * Drift — anonymous one-to-one chat with random people, anywhere.
 *
 * The server only does three things:
 *   1. pairs people who are waiting (preferring shared interests),
 *   2. relays messages between the two people in a chat,
 *   3. handles reports and temporary bans.
 *
 * Nothing is stored except reports (data/reports.ndjson), and IP addresses are
 * only ever kept as salted hashes so they can't be read back.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');

const FLAGS_DIR = path.join(path.dirname(require.resolve('flag-icons/package.json')), 'flags', '4x3');
// Official ISO 3166 countries only (flag-icons also ships regional flags like "eu" or "gb-sct").
const COUNTRIES = require('flag-icons/country.json')
  .filter((c) => c.iso)
  .map((c) => ({ code: c.code.toUpperCase(), name: c.name }));
const COUNTRY_CODES = new Set(COUNTRIES.map((c) => c.code));
// The page loads the same file, so the picker and the server always agree.
const AVATAR_IDS = require('./public/avatars.json').map((a) => a.id);

const LIMITS = {
  messageLength: 1000,
  nicknameMin: 2,
  nicknameMax: 20,
  interests: 5,
  interestLength: 24,
  messageBurst: 6, // messages allowed back to back…
  messageRefillMs: 800, // …then one more every 800 ms
  findBurst: 6, // new-chat requests allowed back to back…
  findRefillMs: 2500, // …then one more every 2.5 s
  transcript: 30, // last messages kept per person, attached to a report
  recentMs: 60_000, // don't rematch the same two people for a minute…
  recentGraceMs: 10_000, // …unless one has waited 10 s and nobody else is around
  reportsToBan: 3, // distinct reporters…
  reportWindowMs: 24 * 60 * 60 * 1000, // …within 24 h…
  banMs: 24 * 60 * 60 * 1000, // …blocks that connection for 24 h
};

const REPORT_REASONS = new Set(['harassment', 'sexual', 'hate', 'spam', 'minor', 'other']);

function createApp({
  // How many proxies sit in front of the server (1 on Railway or behind Nginx; 0 when run directly).
  trustProxy = Number(process.env.TRUST_PROXY) || 0,
  // A header the host's edge sets to the visitor's IP and visitors can't fake, e.g. "cf-connecting-ip"
  // behind Cloudflare (Render). When set and present, it wins over X-Forwarded-For.
  clientIpHeader = (process.env.CLIENT_IP_HEADER || '').trim().toLowerCase(),
  ipSalt = process.env.IP_SALT || crypto.randomBytes(16).toString('hex'),
  dataDir = path.join(__dirname, 'data'),
  limits = {},
} = {}) {
  const L = { ...LIMITS, ...limits };
  const proxyHops = trustProxy === true ? 1 : Math.max(0, Math.floor(Number(trustProxy) || 0));
  const reportsFile = path.join(dataDir, 'reports.ndjson');

  // ── HTTP ──────────────────────────────────────────────────────────────
  const app = express();
  app.disable('x-powered-by');
  if (proxyHops) app.set('trust proxy', proxyHops);

  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
        "connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    next();
  });
  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/flags', express.static(FLAGS_DIR, { maxAge: '30d' }));
  app.get('/countries.json', (_req, res) => res.set('Cache-Control', 'public, max-age=86400').json(COUNTRIES));
  app.get('/health', (_req, res) => res.json({ ok: true, online: io.of('/').sockets.size }));

  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 16 * 1024 });

  // ── State (in memory) ─────────────────────────────────────────────────
  const waiting = new Map(); // socket.id -> time they started waiting (insertion order = fairness)
  const partners = new Map(); // socket.id -> partner socket.id
  const reports = new Map(); // ipHash -> Map(reporter ipHash -> time)
  const bans = new Map(); // ipHash -> banned-until time

  const getSocket = (id) => io.of('/').sockets.get(id);

  /**
   * The visitor's real IP.
   * 1. A trusted edge header (CLIENT_IP_HEADER), when the host provides one. On Render this is
   *    Cloudflare's cf-connecting-ip: the X-Forwarded-For chain there differs between normal
   *    requests and WebSockets, so no single hop count is right for both.
   * 2. Otherwise X-Forwarded-For: each proxy appends the address it saw, so with N trusted proxies
   *    the real client is N entries from the right. Entries further left were sent by the visitor
   *    and can be faked, so they're ignored (otherwise bans could be dodged).
   */
  function ipFrom(headers, address) {
    if (clientIpHeader) {
      const value = headers[clientIpHeader];
      const ip = typeof value === 'string' ? value.split(',')[0].trim() : '';
      if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) return ip;
    }
    if (proxyHops) {
      const fwd = headers['x-forwarded-for'];
      const list = typeof fwd === 'string' ? fwd.split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (list.length) return list[Math.max(0, list.length - proxyHops)];
    }
    return address || 'unknown';
  }
  const clientIp = (socket) => ipFrom(socket.handshake.headers, socket.handshake.address);

  // TEMPORARY: shows a visitor only their own address, so we can confirm how many proxies the
  // host puts in front of the app. Remove once TRUST_PROXY is confirmed.
  function ipReport(headers, address) {
    const fwd = headers['x-forwarded-for'];
    return {
      hops: proxyHops,
      chosen: ipFrom(headers, address),
      forwardedFor: typeof fwd === 'string' ? fwd.split(',').map((s) => s.trim()) : [],
      cfConnectingIp: headers['cf-connecting-ip'] || null,
      trueClientIp: headers['true-client-ip'] || null,
      xRealIp: headers['x-real-ip'] || null,
      remote: address || null,
    };
  }
  app.get('/__ip-check', (req, res) => res.set('Cache-Control', 'no-store').json(ipReport(req.headers, req.socket.remoteAddress)));

  const hashIp = (ip) => crypto.createHash('sha256').update(ipSalt + ip).digest('hex').slice(0, 16);

  function bannedUntil(ipHash) {
    const until = bans.get(ipHash);
    if (!until) return 0;
    if (until <= Date.now()) {
      bans.delete(ipHash);
      return 0;
    }
    return until;
  }

  function takeToken(bucket, burst, refillMs) {
    const now = Date.now();
    bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.last) / refillMs);
    bucket.last = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  function cleanText(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/\r\n?/g, '\n')
      // control characters and invisible direction overrides (used to disguise links)
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, L.messageLength);
  }

  /** Letters (any language), numbers, spaces, _ ' and - only, so nicknames can't carry links or handles. */
  function cleanNickname(raw) {
    if (typeof raw !== 'string') return '';
    const name = raw
      .normalize('NFC')
      .replace(/[^\p{L}\p{M}\p{N} _'-]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, L.nicknameMax)
      .trim();
    return name.length >= L.nicknameMin ? name : '';
  }

  /** An ISO country code, or '' when the person would rather not say. */
  function cleanCountry(raw) {
    const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    return COUNTRY_CODES.has(code) ? code : '';
  }

  /** One of the avatars in public/avatars.json; anything else becomes the first one. */
  const cleanAvatar = (raw) => (AVATAR_IDS.includes(raw) ? raw : AVATAR_IDS[0]);

  function cleanInterests(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const tag = item
        .toLowerCase()
        .replace(/[^\p{L}\p{N} +#.&-]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, L.interestLength);
      if (tag && !out.includes(tag)) out.push(tag);
      if (out.length === L.interests) break;
    }
    return out;
  }

  // ── Matching ──────────────────────────────────────────────────────────
  function isRecent(socket, otherId) {
    const until = socket.data.recent.get(otherId);
    if (!until) return false;
    if (until <= Date.now()) {
      socket.data.recent.delete(otherId);
      return false;
    }
    return true;
  }

  function findPartner(socket, allowRecent) {
    const mine = socket.data.interests;
    let best = null;
    let bestShared = [];
    for (const id of waiting.keys()) {
      if (id === socket.id) continue;
      const other = getSocket(id);
      if (!other) {
        waiting.delete(id);
        continue;
      }
      if (socket.data.blocked.has(id) || other.data.blocked.has(socket.id)) continue;
      if (!allowRecent && (isRecent(socket, id) || isRecent(other, socket.id))) continue;
      const shared = mine.filter((tag) => other.data.interests.includes(tag));
      if (!best || shared.length > bestShared.length) {
        best = other;
        bestShared = shared;
      }
      if (!mine.length) break; // no interests: the longest-waiting person is the best match
    }
    return best ? { other: best, shared: bestShared } : null;
  }

  function pair(a, b, shared) {
    waiting.delete(a.id);
    waiting.delete(b.id);
    partners.set(a.id, b.id);
    partners.set(b.id, a.id);
    for (const s of [a, b]) {
      s.data.transcript = [];
      s.data.lastTyping = false;
    }
    a.emit('matched', { shared, partner: b.data.profile });
    b.emit('matched', { shared, partner: a.data.profile });
  }

  function matchOrWait(socket) {
    const found = findPartner(socket, false);
    if (found) pair(socket, found.other, found.shared);
    else {
      waiting.set(socket.id, Date.now());
      socket.emit('waiting');
    }
  }

  const snapshot = (s) => ({
    id: s.id,
    ipHash: s.data.ipHash,
    profile: s.data.profile,
    transcript: s.data.transcript.slice(),
  });

  /** Ends the socket's current chat, if any. The partner is told the stranger left. */
  function endChat(socket) {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;
    partners.delete(socket.id);
    partners.delete(partnerId);
    const until = Date.now() + L.recentMs;
    socket.data.recent.set(partnerId, until);
    const partner = getSocket(partnerId);
    socket.data.lastPartner = partner ? snapshot(partner) : null;
    if (partner) {
      partner.data.recent.set(socket.id, until);
      partner.data.lastPartner = snapshot(socket);
      partner.emit('partner_left');
    }
  }

  // Someone who skipped (or was skipped) can't be rematched with the same person straight away.
  // If both have been waiting a while and nobody else is online, let them meet again.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, since] of waiting) {
      if (!waiting.has(id) || now - since < L.recentGraceMs) continue;
      const socket = getSocket(id);
      if (!socket) {
        waiting.delete(id);
        continue;
      }
      const found = findPartner(socket, true);
      if (found) pair(socket, found.other, found.shared);
    }
  }, 2000);
  sweep.unref();

  // Online count, broadcast only when it changes.
  let lastOnline = -1;
  const onlineTicker = setInterval(() => {
    const n = io.of('/').sockets.size;
    if (n !== lastOnline) {
      lastOnline = n;
      io.emit('online', n);
    }
  }, 2000);
  onlineTicker.unref();

  server.on('close', () => {
    clearInterval(sweep);
    clearInterval(onlineTicker);
  });

  // ── Reports & bans ────────────────────────────────────────────────────
  function saveReport(record) {
    fs.mkdir(dataDir, { recursive: true }, (mkErr) => {
      if (mkErr) return console.error('Could not create data folder:', mkErr.message);
      fs.appendFile(reportsFile, JSON.stringify(record) + '\n', (err) => {
        if (err) console.error('Could not save report:', err.message);
      });
    });
  }

  function countReport(targetIp, reporterIp) {
    if (targetIp === reporterIp) return; // same network: never counts toward a ban
    const now = Date.now();
    const byReporter = reports.get(targetIp) || new Map();
    byReporter.set(reporterIp, now);
    for (const [ip, at] of byReporter) if (now - at > L.reportWindowMs) byReporter.delete(ip);
    reports.set(targetIp, byReporter);
    if (byReporter.size < L.reportsToBan) return;

    const until = now + L.banMs;
    bans.set(targetIp, until);
    reports.delete(targetIp);
    for (const s of io.of('/').sockets.values()) {
      if (s.data.ipHash !== targetIp) continue;
      s.data.banned = true;
      endChat(s);
      waiting.delete(s.id);
      s.emit('banned', { until });
      setTimeout(() => s.disconnect(true), 250);
    }
  }

  // ── Connections ───────────────────────────────────────────────────────
  io.on('connection', (socket) => {
    const ipHash = hashIp(clientIp(socket));
    const until = bannedUntil(ipHash);
    if (until) {
      socket.emit('banned', { until });
      setTimeout(() => socket.disconnect(true), 250);
      return;
    }

    socket.data = {
      ipHash,
      profile: { nickname: '', country: '', avatar: AVATAR_IDS[0] },
      interests: [],
      transcript: [],
      recent: new Map(), // partner socket.id -> don't-rematch-until
      blocked: new Set(), // people this socket reported or was reported by: never rematched
      reported: new Set(), // partner socket.ids this socket already reported
      lastPartner: null,
      lastTyping: false,
      banned: false,
      messages: { tokens: L.messageBurst, last: Date.now() },
      finds: { tokens: L.findBurst, last: Date.now() },
    };
    socket.emit('online', io.of('/').sockets.size);

    const ack = (fn) => (typeof fn === 'function' ? fn : () => {});

    socket.on('find', (payload) => {
      if (socket.data.banned) return;
      if (!payload || payload.agreed !== true) {
        socket.emit('search_failed', { text: 'Please confirm you are 18 or older and agree to the community rules.' });
        return;
      }
      const nickname = cleanNickname(payload.nickname);
      if (!nickname) {
        socket.emit('search_failed', {
          text: `Choose a nickname of ${L.nicknameMin}–${L.nicknameMax} letters or numbers.`,
        });
        return;
      }
      if (!takeToken(socket.data.finds, L.findBurst, L.findRefillMs)) {
        endChat(socket);
        waiting.delete(socket.id);
        socket.emit('search_failed', { text: 'You’re skipping very fast. Take a breath, then start a new chat.' });
        return;
      }
      socket.data.profile = {
        nickname,
        country: cleanCountry(payload.country),
        avatar: cleanAvatar(payload.avatar),
      };
      socket.data.interests = cleanInterests(payload.interests);
      endChat(socket);
      waiting.delete(socket.id); // a repeat request goes to the back of the line
      matchOrWait(socket);
    });

    // TEMPORARY: same check over the chat connection itself. Remove with /__ip-check.
    socket.on('ip_check', (cb) => {
      if (typeof cb === 'function') cb(ipReport(socket.handshake.headers, socket.handshake.address));
    });

    socket.on('leave', () => {
      endChat(socket);
      waiting.delete(socket.id);
    });

    socket.on('message', (raw, cb) => {
      const reply = ack(cb);
      const partnerId = partners.get(socket.id);
      if (!partnerId) return reply({ ok: false, error: 'This chat has ended.' });
      if (!takeToken(socket.data.messages, L.messageBurst, L.messageRefillMs)) {
        return reply({ ok: false, error: 'You’re sending messages too fast. Wait a moment.' });
      }
      const text = cleanText(raw);
      if (!text) return reply({ ok: false, error: 'Empty message.' });
      const t = socket.data.transcript;
      t.push({ at: new Date().toISOString(), text });
      if (t.length > L.transcript) t.shift();
      io.to(partnerId).emit('message', { text });
      reply({ ok: true });
    });

    socket.on('typing', (isTyping) => {
      const partnerId = partners.get(socket.id);
      const value = isTyping === true;
      if (!partnerId || value === socket.data.lastTyping) return;
      socket.data.lastTyping = value;
      io.to(partnerId).emit('typing', value);
    });

    socket.on('report', (payload, cb) => {
      const reply = ack(cb);
      const reason = REPORT_REASONS.has(payload && payload.reason) ? payload.reason : 'other';
      endChat(socket); // reporting always ends the current chat
      const target = socket.data.lastPartner;
      if (!target) return reply({ ok: false, error: 'There’s no one to report right now.' });
      if (socket.data.reported.has(target.id)) return reply({ ok: true });

      socket.data.reported.add(target.id);
      socket.data.blocked.add(target.id);
      const targetSocket = getSocket(target.id);
      if (targetSocket) targetSocket.data.blocked.add(socket.id);

      saveReport({
        at: new Date().toISOString(),
        reason,
        reported: target.ipHash,
        reportedProfile: target.profile,
        reporter: socket.data.ipHash,
        messages: target.transcript, // only what the reported person sent
      });
      countReport(target.ipHash, socket.data.ipHash);
      reply({ ok: true });
    });

    socket.on('disconnect', () => {
      endChat(socket);
      waiting.delete(socket.id);
    });
  });

  return { app, server, io };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createApp();
  server.listen(port, () => console.log(`Drift is running at http://localhost:${port}`));
}

module.exports = { createApp, LIMITS, COUNTRIES };
