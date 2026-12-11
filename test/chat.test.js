'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../server');

let server;
let url;
let dataDir;
const clients = [];

/** Each test gets a fresh server. `ips` lets a test pretend clients are on different networks. */
async function start(limits = {}, options = {}) {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-'));
  ({ server } = createApp({ trustProxy: true, ipSalt: 'test', dataDir, limits, ...options }));
  await new Promise((resolve) => server.listen(0, resolve));
  url = `http://localhost:${server.address().port}`;
}

function client(ip = '10.0.0.1', headers = { 'x-forwarded-for': ip }) {
  const socket = connect(url, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: headers,
  });
  clients.push(socket);
  return new Promise((resolve) => socket.on('connect', () => resolve(socket)));
}

const once = (socket, event, ms = 2000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), ms);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });

const nothing = (socket, event, ms = 400) =>
  new Promise((resolve, reject) => {
    const handler = () => reject(new Error(`unexpected "${event}"`));
    socket.once(event, handler);
    setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, ms);
  });

const find = (socket, interests = [], profile = { nickname: 'Tester', country: 'NG' }) =>
  socket.emit('find', { agreed: true, interests, ...profile });

async function pairUp(a, b) {
  const matched = Promise.all([once(a, 'matched'), once(b, 'matched')]);
  find(a);
  find(b);
  return matched;
}

beforeEach(() => start());
afterEach(async () => {
  clients.splice(0).forEach((s) => s.disconnect());
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('two waiting people are paired and can message each other', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);

  const received = once(b, 'message');
  const res = await a.emitWithAck('message', '  hello from Lagos  ');
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(await received, { text: 'hello from Lagos' });
});

test('each person sees the other’s nickname and country', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  const matched = Promise.all([once(a, 'matched'), once(b, 'matched')]);
  find(a, [], { nickname: '  Ayo  ', country: 'ng', avatar: 'owl' });
  find(b, [], { nickname: 'Inês', country: 'PT', avatar: 'robot' });
  const [aMatch, bMatch] = await matched;
  assert.deepEqual(aMatch.partner, { nickname: 'Inês', country: 'PT', avatar: 'robot' });
  assert.deepEqual(bMatch.partner, { nickname: 'Ayo', country: 'NG', avatar: 'owl' });
});

test('an unknown avatar falls back to the first one in the list', async () => {
  const avatars = await (await fetch(`${url}/avatars.json`)).json();
  assert.equal(avatars.length, 16);
  const [a, b] = await Promise.all([client(), client()]);
  const matched = once(b, 'matched');
  find(a, [], { nickname: 'Hacker', country: 'NG', avatar: '<img src=x onerror=alert(1)>' });
  find(b);
  assert.equal((await matched).partner.avatar, avatars[0].id);
});

test('country is optional, and anything that isn’t a real country is dropped', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  const matched = Promise.all([once(a, 'matched'), once(b, 'matched')]);
  find(a, [], { nickname: 'NoCountry', country: '' });
  find(b, [], { nickname: 'Fake', country: 'EU' });
  const [aMatch, bMatch] = await matched;
  assert.equal(aMatch.partner.country, '');
  assert.equal(bMatch.partner.country, '');
});

test('a nickname is required and can’t carry links or handles', async () => {
  const a = await client();
  for (const nickname of [undefined, '', 'x', '@!/:.']) {
    const failed = once(a, 'search_failed');
    a.emit('find', { agreed: true, nickname, country: 'NG' });
    assert.match((await failed).text, /nickname/i);
  }

  const b = await client();
  const matched = Promise.all([once(a, 'matched'), once(b, 'matched')]);
  find(a, [], { nickname: 'visit www.spam.com/now', country: 'NG' });
  find(b);
  const [, bMatch] = await matched;
  assert.equal(bMatch.partner.nickname, 'visit wwwspamcomnow');
});

test('the country list and flag images are served', async () => {
  const list = await (await fetch(`${url}/countries.json`)).json();
  assert.ok(list.length > 240);
  assert.deepEqual(list.find((c) => c.code === 'NG'), { code: 'NG', name: 'Nigeria' });
  assert.ok(!list.some((c) => c.code === 'EU'));
  const flag = await fetch(`${url}/flags/ng.svg`);
  assert.equal(flag.status, 200);
  assert.match(flag.headers.get('content-type'), /svg/);
});

test('searching without agreeing to the rules is refused', async () => {
  const a = await client();
  const failed = once(a, 'search_failed');
  a.emit('find', { interests: [] });
  assert.match((await failed).text, /18/);
});

test('shared interests are preferred and reported back', async () => {
  const [a, b, c] = await Promise.all([client(), client(), client()]);
  // a and b just chatted and both skipped, so both are waiting (they can't be rematched yet).
  await pairUp(a, b);
  find(a, ['football']);
  await once(a, 'waiting');
  find(b, ['design']);
  await once(b, 'waiting');

  // c shares "design" with b, so c gets b even though a has waited longer.
  const matches = Promise.all([once(c, 'matched'), once(b, 'matched')]);
  find(c, ['Design', 'chess']);
  const [cMatch, bMatch] = await matches;
  assert.deepEqual(cMatch.shared, ['design']);
  assert.deepEqual(bMatch.shared, ['design']);
  await nothing(a, 'matched', 200);
});

test('skipping tells the other person and starts a new search', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);

  const left = once(b, 'partner_left');
  find(a); // skip
  await left;
  // Both look again, but with only two people online they aren't rematched straight away.
  find(b);
  await nothing(a, 'matched', 300);
  const res = await b.emitWithAck('message', 'anyone there?');
  assert.equal(res.ok, false);
});

test('people who skipped each other meet again after the grace period if alone', async () => {
  clients.splice(0).forEach((s) => s.disconnect());
  await new Promise((resolve) => server.close(resolve));
  await start({ recentGraceMs: 100 });

  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);
  const rematch = Promise.all([once(a, 'matched', 4000), once(b, 'matched', 4000)]);
  find(a);
  find(b);
  await rematch;
});

test('typing indicators are relayed', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);
  const typing = once(b, 'typing');
  a.emit('typing', true);
  assert.equal(await typing, true);
});

test('messages are cleaned and capped', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);
  const received = once(b, 'message');
  await a.emitWithAck('message', `hi‮evil\u0000\n\n\n\nthere${'x'.repeat(2000)}`);
  const { text } = await received;
  assert.ok(!text.includes('‮') && !text.includes('\u0000'));
  assert.ok(text.startsWith('hievil\n\nthere'));
  assert.equal(text.length, 1000);
});

test('sending too fast is rate limited', async () => {
  const [a, b] = await Promise.all([client(), client()]);
  await pairUp(a, b);
  const results = [];
  for (let i = 0; i < 10; i += 1) results.push(await a.emitWithAck('message', `spam ${i}`));
  assert.ok(results.some((r) => r.ok === false && /too fast/.test(r.error)));
});

test('reporting ends the chat, saves the report and blocks a rematch', async () => {
  const a = await client('10.0.0.1');
  const b = await client('10.0.0.2');
  await pairUp(a, b);
  await b.emitWithAck('message', 'something nasty');

  const left = once(b, 'partner_left');
  const res = await a.emitWithAck('report', { reason: 'harassment' });
  assert.deepEqual(res, { ok: true });
  await left;

  await new Promise((r) => setTimeout(r, 100));
  const [record] = fs.readFileSync(path.join(dataDir, 'reports.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(record.reason, 'harassment');
  assert.equal(record.messages[0].text, 'something nasty');
  assert.deepEqual(record.reportedProfile, { nickname: 'Tester', country: 'NG', avatar: 'fox' });
  assert.notEqual(record.reported, '10.0.0.2'); // only a hash is stored

  find(a);
  find(b);
  await nothing(a, 'matched', 500);
});

test('three reports from different people ban the reported connection', async () => {
  const bad = await client('10.0.0.66');
  const reporters = await Promise.all(['10.0.0.1', '10.0.0.2', '10.0.0.3'].map((ip) => client(ip)));

  let banned;
  for (const [i, reporter] of reporters.entries()) {
    if (i === reporters.length - 1) banned = once(bad, 'banned');
    await pairUp(reporter, bad);
    await reporter.emitWithAck('report', { reason: 'spam' });
    reporter.emit('leave');
  }
  const { until } = await banned;
  assert.ok(until > Date.now());

  const again = connect(url, { transports: ['websocket'], forceNew: true, extraHeaders: { 'x-forwarded-for': '10.0.0.66' } });
  clients.push(again);
  await once(again, 'banned');

  // Faking an address in front doesn't help: only the one the host's proxy added counts.
  const spoofed = connect(url, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: { 'x-forwarded-for': '1.2.3.4, 10.0.0.66' },
  });
  clients.push(spoofed);
  await once(spoofed, 'banned');
});

test('behind Cloudflare, the trusted edge header identifies people, not X-Forwarded-For', async () => {
  clients.splice(0).forEach((s) => s.disconnect());
  await new Promise((resolve) => server.close(resolve));
  await start({}, { clientIpHeader: 'cf-connecting-ip', trustProxy: 1 });

  // Everyone arrives through the same internal proxy address, as on Render; only the header differs.
  const via = (ip) => ({ 'cf-connecting-ip': ip, 'x-forwarded-for': `${ip}, 162.158.0.1, 10.193.0.1` });
  const bad = await client(undefined, via('198.51.100.66'));
  const reporters = await Promise.all(['198.51.100.1', '198.51.100.2', '198.51.100.3'].map((ip) => client(undefined, via(ip))));

  let banned;
  for (const [i, reporter] of reporters.entries()) {
    if (i === reporters.length - 1) banned = once(bad, 'banned');
    await pairUp(reporter, bad);
    await reporter.emitWithAck('report', { reason: 'spam' });
    reporter.emit('leave');
  }
  await banned;

  // A different address in X-Forwarded-For doesn't help: the header decides.
  const again = connect(url, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: { 'cf-connecting-ip': '198.51.100.66', 'x-forwarded-for': '203.0.113.5' },
  });
  clients.push(again);
  await once(again, 'banned');

  // And someone else on the same internal proxy address is not affected.
  const bystander = await client(undefined, via('198.51.100.7'));
  await nothing(bystander, 'banned', 400);
});
