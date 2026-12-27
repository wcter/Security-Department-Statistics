/** Drives the real collector against a stand-in for the Roblox API. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROLES = [
  { id: 1, name: 'Guest', rank: 0 },
  { id: 100, name: 'Member', rank: 1, isBase: true },
  { id: 101, name: 'Security Intern', rank: 1 },
  { id: 120, name: 'Security Cadet', rank: 20 },
  { id: 140, name: 'Security Guard', rank: 40 },
  { id: 252, name: 'O5 Council', rank: 252 },
  { id: 253, name: 'Overseer', rank: 253 },
];
const INTERN = 101, CADET = 120, GUARD = 140, COUNCIL = 252, OVERSEER = 253, MEMBER = 100;

const hashOf = (id) => String(id).padStart(32, 'A');
const api = { names: null, zeroCounts: false, cutShort: null, pictures: false, asked: 0, roster: {}, limited: new Set(), limitOnce: 0, failFirst: {} };
const user = (id) => ({ userId: id, username: api.names ? api.names(id) : `user${id}`, displayName: api.names ? api.names(id) : `User ${id}` });

let server; let dir; let collect;
const HOUR = 3600e3;
let clock = Date.parse('2026-01-01T00:00:00Z');

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname.endsWith('/avatar-headshot')) {
      api.asked++;
      return send(api.pictures ? { data: url.searchParams.get('userIds').split(',').map((id) => ({
        targetId: Number(id), state: 'Completed', imageUrl: `https://tr.rbxcdn.com/30DAY-AvatarHeadshot-${hashOf(id)}-Png/100/100/AvatarHeadshot/Webp/noFilter`,
      })) } : {}, api.pictures ? 200 : 500);
    }
    const everyone = [...new Set(Object.values(api.roster).flat())].sort((a, b) => a - b);
    if (api.limitOnce > 0) { api.limitOnce--; return send({}, 429); }
    if (url.pathname.endsWith('/roles')) {
      return send({ roles: ROLES.map((r) => ({ ...r, memberCount: r.isBase ? everyone.length : api.zeroCounts ? 0 : (api.roster[r.id] || []).length })) });
    }
    const m = url.pathname.match(/\/roles\/(\d+)\/users$/);
    if (!m) return send({ id: 7, name: 'Test group', memberCount: everyone.length });
    const roleId = Number(m[1]);
    if (api.limited.has(roleId)) return send({}, 429);
    if (api.failFirst[roleId]-- > 0) return send({}, 500);
    const list = roleId === MEMBER ? everyone : api.roster[roleId] || [];
    const from = Number(url.searchParams.get('cursor') || 0);
    if (from && api.cutShort?.role === roleId) return send(api.cutShort.missing ? {} : { data: [], nextPageCursor: null }, api.cutShort.missing ? 404 : 200);
    const next = from + 2 < list.length ? String(from + 2) : null;
    return send({ data: list.slice(from, from + 2).map(user), nextPageCursor: next });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.RGS_API_BASE = `http://127.0.0.1:${server.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-'));
  process.env.RGS_DATA_DIR = dir;
  ({ collect } = await import('../scripts/collect.mjs'));
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  Object.assign(api, { roster: { [INTERN]: [1, 2, 3], [CADET]: [4], [OVERSEER]: [9] }, limited: new Set(), limitOnce: 0, failFirst: {}, pictures: false, asked: 0, cutShort: null, names: null, zeroCounts: false });
});

const cfg = {
  groupId: 7,
  tracking: { leaveGracePeriod: 2, leaveGraceMinutes: 60, heartbeatMinutes: 55 },
  collection: { minRequestGapMs: 0, maxRetries: 1, baseBackoffMs: 1, maxBackoffMs: 2, rolePasses: 2 },
};
const quiet = { log() {} };
const run = (minutes = 15) => collect({ cfg, now: (clock += minutes * 60e3), log: quiet });
const rows = (f) => (fs.existsSync(path.join(dir, f))
  ? fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const member = (id) => rows('members.ndjson').find((m) => m.id === id);
const types = (r) => r.events.map((e) => `${e.type}:${e.id}`).sort();

test('the first run is a baseline, not a wave of joins', async () => {
  const r = await run();
  assert.deepEqual(r.events, []);
  assert.equal(rows('members.ndjson').length, 5);
  assert.equal(member(9).ri, OVERSEER); // not clobbered by the everyone-list
});

test('joins, promotions, demotions and departures are logged', async () => {
  await run();
  api.roster = { [INTERN]: [1, 4, 5], [CADET]: [2], [OVERSEER]: [9] }; // 3 is gone
  assert.deepEqual(types(await run()), ['demote:4', 'join:5', 'promote:2']);
  assert.deepEqual(types(await run(60)), ['leave:3'], 'only after a second miss');
  api.roster[INTERN].push(3);
  assert.deepEqual(types(await run()), ['rejoin:3']);
});

test('blank usernames, or a crowd renamed at once, are not believed', async () => {
  const crowd = Array.from({ length: 30 }, (_, i) => 1001 + i);
  api.roster = { [INTERN]: crowd, [CADET]: [4] };
  await run();
  for (const names of [() => '', () => null, (id) => `wrong${id}`]) {
    api.names = names;
    assert.deepEqual(types(await run()), []);
    assert.deepEqual([member(4).u, member(4).d], ['user4', 'User 4']);
  }
  api.names = () => '';
  api.roster = { [INTERN]: [...crowd, 4], [CADET]: [] };
  assert.deepEqual((await run()).events.map((e) => [e.type, e.u]), [['demote', 'user4']], 'other changes still count, under the known name');
  api.roster = { [INTERN]: crowd, [CADET]: [4] };
  await run();
  api.names = (id) => (id === 5 ? '' : id === 4 ? 'Real_Change' : `user${id}`);
  api.roster[CADET] = [4, 5];
  assert.deepEqual(types(await run()), ['rename:4'], 'one real change is still logged, a nameless newcomer waits');
  api.names = (id) => (id === 4 ? 'Real_Change' : `user${id}`);
  assert.deepEqual(types(await run()), ['join:5']);
});

test('rank counts of zero do not empty the ranks', async () => {
  await run();
  api.zeroCounts = true;
  for (let i = 0; i < 6; i++) assert.deepEqual(types(await run()), []);
  assert.equal(member(4).ri, CADET);
});

test('someone is only gone after an hour, however often the group is checked', async () => {
  await run();
  api.roster[INTERN] = [1, 2];
  assert.deepEqual(types(await run()), []);
  assert.deepEqual(types(await run()), []);
  assert.equal((await run()).publish, false, 'waiting publishes nothing');
  api.roster[INTERN] = [1, 2, 3]; // back within the hour: it was a glitch
  assert.deepEqual(types(await run()), []);
  assert.equal(member(3).missAt, undefined);

  api.roster[INTERN] = [1, 2]; // the hour starts again
  for (let i = 0; i < 4; i++) assert.deepEqual(types(await run()), [], `${i * 15} minutes`);
  assert.deepEqual(types(await run()), ['leave:3']);
  assert.deepEqual(types(await run()), [], 'logged once');

  api.roster[INTERN] = [1]; // hours apart, one miss is still not enough
  assert.deepEqual(types(await run(240)), []);
  assert.deepEqual(types(await run(240)), ['leave:2']);
});

test('losing every rank also has to last an hour', async () => {
  await run();
  api.roster = { [INTERN]: [1, 2, 3], [OVERSEER]: [9], [MEMBER]: [4] };
  for (let i = 0; i < 4; i++) assert.deepEqual(types(await run()), [], `${i * 15} minutes`);
  assert.deepEqual(types(await run()), ['demote:4']);
  assert.equal(member(4).noroleAt, undefined);
});

test('a rate-limited role never demotes the people in it', async () => {
  await run();
  api.limited.add(OVERSEER);
  for (let i = 0; i < 4; i++) {
    const r = await run();
    assert.equal(r.complete, false);
    assert.deepEqual(r.events, []);
  }
  assert.equal(member(9).ri, OVERSEER);
  api.limited.clear();
  assert.deepEqual((await run()).events, []);
});

test('someone holding two roles is not demoted while the higher one cannot be read', async () => {
  api.roster = { [INTERN]: [1, 4], [CADET]: [4] };
  await run();
  api.limited.add(CADET);
  for (let i = 0; i < 6; i++) assert.deepEqual((await run()).events, []);
  assert.equal(member(4).ri, CADET);
});

test('a role that fails is read again at the end', async () => {
  api.failFirst = { [CADET]: 2 }; // both tries of the first round
  const r = await run();
  assert.equal(r.complete, true);
  assert.equal(member(4).ri, CADET);
});

test('a short burst of rate limiting is waited out', async () => {
  await run();
  api.limitOnce = 1;
  assert.equal((await run()).complete, true);
});

test('nobody is marked as gone after an incomplete read', async () => {
  await run();
  api.limited.add(CADET);
  api.roster[INTERN] = [1, 2];
  await run(); await run(); await run();
  assert.equal(member(3).left, null);
});

test('someone holding two roles is always recorded at the higher one', async () => {
  api.roster = { [INTERN]: [1], [GUARD]: [1], [COUNCIL]: [8], [OVERSEER]: [8] };
  await run();
  assert.equal(member(1).ri, GUARD);
  assert.equal(member(8).ri, OVERSEER);
  for (let i = 0; i < 5; i++) assert.deepEqual((await run()).events, []);
});

test('quiet checks write nothing until the hourly heartbeat', async () => {
  await run();
  const stamp = () => fs.readdirSync(dir).map((f) => f + fs.readFileSync(path.join(dir, f), 'utf8')).join();
  const first = stamp();
  assert.equal((await run(15)).publish, false);
  assert.equal((await run(15)).publish, false);
  assert.equal(stamp(), first);
  assert.equal((await run(30)).publish, true);
  assert.notEqual(stamp(), first);
});

test('pictures are looked up for newcomers, refreshed every few days, and never break a check', async () => {
  assert.equal((await run()).complete, true); // the picture service is down
  api.pictures = true;
  await run();
  const pictures = () => JSON.parse(fs.readFileSync(path.join(dir, 'avatars.json'), 'utf8')).hashes;
  assert.equal(pictures()[9], hashOf(9));
  api.asked = 0;
  await run();
  assert.equal(api.asked, 0);
  api.roster[INTERN].push(77);
  await run();
  assert.equal(pictures()[77], hashOf(77));
  assert.equal(api.asked, 1);
  await run(4 * 24 * 60);
  assert.equal(api.asked, 2);
});

test('a list that stops halfway is a failed read, not people leaving', async () => {
  api.roster[INTERN] = [1, 2, 3, 5, 6, 7, 8, 10];
  api.roster[MEMBER] = [];
  await run();
  for (const missing of [false, true]) {
    for (const role of [INTERN, MEMBER]) {
      api.cutShort = { role, missing };
      for (let i = 0; i < 3; i++) {
        const r = await run();
        assert.deepEqual([r.complete, r.events], [false, []]);
      }
    }
  }
  api.cutShort = null;
  const r = await run();
  assert.deepEqual([r.complete, r.events], [true, []]);
});

test('a damaged or emptied members file stops the check instead of starting over', async () => {
  await run();
  await run();
  const file = path.join(dir, 'members.ndjson');
  const good = fs.readFileSync(file, 'utf8');
  for (const [bad, why] of [['', /empty/], [good.slice(0, -10), /damaged at line 5/], [good.replace('\n', '\n<<<<<<< HEAD\n'), /damaged at line 2/]]) {
    fs.writeFileSync(file, bad);
    await assert.rejects(run(), why);
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'left as it is');
  }
  fs.writeFileSync(file, good);
  assert.deepEqual((await run()).events, []);
});

test('an empty roster is refused', async () => {
  await run();
  const saved = fs.readFileSync(path.join(dir, 'members.ndjson'), 'utf8');
  api.roster = {};
  await assert.rejects(run(), /empty roster/);
  assert.equal(fs.readFileSync(path.join(dir, 'members.ndjson'), 'utf8'), saved);
});
