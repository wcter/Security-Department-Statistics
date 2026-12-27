/** Username changes on Discord, against a stand-in for Discord. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postChanges, isNews, chain } from '../scripts/discord.mjs';

const TOKEN = 'sEcReT-token_123';
const WEBHOOK = `https://discord.com/api/webhooks/111222333444555666/${TOKEN}`;
const TAG = '1234567890123456789';
const LINE = '▬'.repeat(30);
const START = '2027-01-10T00:00:00.000Z';
const EARLY = '2027-01-02T00:00:00.000Z';
const NEW = '2027-01-10T05:00:00.000Z';
const setup = (discord = {}) => ({
  discord: { tagId: TAG, ...discord }, roster: { hideFromRank: 252, hideDividerRoles: true, alwaysShow: [{ id: 9 }] },
});

let dir; let calls; let answers; let lines; let clock;
const file = (name) => path.join(dir, name);
const put = (name, rows) => fs.writeFileSync(file(name), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const tracker = () => (fs.existsSync(file('discord-log.ndjson'))
  ? fs.readFileSync(file('discord-log.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.body);
const titles = () => posts().map((p) => `${p.content.match(/#UC-\w+/)[0]} ${p.thread_name}`);
const run = (more = {}) => postChanges({
  dataDir: dir, cfg: setup(), webhook: WEBHOOK, log: (l) => lines.push(l), now: () => new Date(clock),
  wait: async (ms) => { calls.push(`wait ${ms}`); },
  fetcher: async (url, init) => {
    calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    const answer = answers.shift() ?? { status: 200 };
    if (answer instanceof Error) throw answer;
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body ?? {} };
  },
  ...more,
});
const person = (id, u, ri = 101, names = []) => ({ id, u, ri, left: null, names });

const parse = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-'));
  [calls, answers, lines] = [[], [], []];
  clock = Date.parse('2027-01-11T00:00:00Z');
  fs.writeFileSync(file('roles.json'), JSON.stringify([
    { id: 101, name: 'Security Intern', rank: 1 }, { id: 140, name: 'Security Guard', rank: 40 }, { id: 252, name: 'O5 Council', rank: 252 },
  ]));
  fs.writeFileSync(file('discord.json'), JSON.stringify({ startedAt: START }));
  put('members.ndjson', [
    person(1, 'only_one_name'), person(2, 'council', 252, [[EARLY, 'x']]), { ...person(4, 'gone', 101, [[EARLY, 'y']]), left: EARLY },
    person(3, 'My_Name', 140, [[EARLY, 'First'], [START, 'Middle']]), person(9, 'boss', 252, [[EARLY, 'old_boss']]),
  ]);
});
afterEach(() => {
  assert.ok(!lines.join('\n').includes(TOKEN) && !lines.join('\n').includes('webhooks/'), 'the webhook must never be printed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('it starts with everybody who had another username, and nobody else', async () => {
  assert.deepEqual(await run(), { posted: 2, waiting: 0, problem: null });
  assert.deepEqual(titles(), ['#UC-1 boss', '#UC-2 My_Name']);
  assert.equal(calls[1].url, `https://discord.com/api/v10/webhooks/111222333444555666/${TOKEN}?wait=true`);
  assert.deepEqual(posts()[1], {
    thread_name: 'My_Name',
    applied_tags: [TAG],
    allowed_mentions: { parse: [] },
    flags: 4096,
    content: [
      '**Member:** My\\_Name (3), Security Guard', LINE, '**Reference ID:** #UC-2', LINE,
      '**Reason:** Username Change: `First` -> `Middle` -> `My_Name`',
      '-# Note: these entries are for everybody in the group currently and do not represent a live update',
    ].join('\n'),
  });
  await run();
  assert.equal(posts().length, 2, 'a second check posts nothing again');
  assert.deepEqual(tracker()[1], { n: 2, t: '2027-01-11T00:00:00.000Z', id: 3, u: 'My_Name' });
});

test('a new change carries on the count, starts at the last logged name and has no note', async () => {
  put('discord-log.ndjson', [{ n: 7, t: START, id: 3, u: 'Middle' }, { n: 8, t: START, id: 9, u: 'boss' }]);
  put('members.ndjson', [
    person(1, 'Second', 101, [[NEW, 'only_one_name']]), person(9, 'boss', 252, [[EARLY, 'old_boss']]), person(6, 'just_joined'),
    person(3, 'Newest', 140, [[EARLY, 'First'], [START, 'Middle'], ['2027-01-10T06:00:00.000Z', 'My_Name']]),
  ]);
  await run();
  assert.deepEqual(titles(), ['#UC-9 Second', '#UC-10 Newest']);
  assert.match(posts()[0].content, /\*\*Reason:\*\* Username Change: `only_one_name` -> `Second`$/);
  assert.match(posts()[1].content, /\*\*Reason:\*\* Username Change: `Middle` -> `My_Name` -> `Newest`$/);
  assert.equal(posts()[0].flags, undefined);
});

test('paused holds everything back except a test post', async () => {
  const paused = { cfg: setup({ paused: true }) };
  assert.deepEqual(await run(paused), { posted: 0, waiting: 2, problem: null });
  assert.equal(calls.length, 0);
  answers = [{ status: 200, body: { channel_id: '999888777666554321', token: TOKEN } }];
  await run({ ...paused, checkWebhook: true, testPost: true });
  assert.match(lines[1], /channel ending in 4321\.$/);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'POST']);
  assert.match(posts()[0].thread_name, /test/);
  assert.match(posts()[0].content, /#UC-TEST/);
  assert.deepEqual(tracker(), []);
});

test('a deleted webhook or a failed test post is reported, and nothing else is sent', async () => {
  const gone = { status: 404, body: { code: 10015 } };
  answers = [gone];
  assert.deepEqual(await run({ checkWebhook: true }), { posted: 0, waiting: 2, problem: 'the webhook no longer exists' });
  answers = [gone];
  assert.match((await run({ testPost: true })).problem, /^the test post failed: the webhook no longer exists$/);
  assert.equal(calls.length, 2);
  assert.equal((await run({ checkWebhook: true, testPost: true })).posted, 2, 'both fine: carries on with the real ones');
});

test('someone without a rank is logged as such', async () => {
  put('members.ndjson', [person(5, 'New', 100, [[EARLY, 'Old']])]);
  fs.writeFileSync(file('roles.json'), JSON.stringify([{ id: 100, name: 'Member', rank: 1, isBase: true }]));
  await run();
  assert.match(posts()[0].content, /^\*\*Member:\*\* New \(5\), No rank\n/);
});

test('nothing is lost or repeated while something is missing or Discord is down', async () => {
  for (const [more, problem] of [
    [{ webhook: '' }, false], [{ cfg: setup({ tagId: '' }) }, false], [{ cfg: setup({ tagId: 'Non-punishment' }) }, true], [{ webhook: `https://evil.example/${TOKEN}` }, true],
  ]) {
    const r = await run(more);
    assert.deepEqual([r.posted, r.waiting, !!r.problem, calls.length], [0, 2, problem, 0]);
  }
  for (const [answer, problem] of [
    [new Error(`fetch failed ${WEBHOOK}`, { cause: { code: 'ENOTFOUND' } }), false], [{ status: 502 }, false], [{ status: 503 }, false], [{ status: 429, body: { retry_after: 900 } }, false],
    [{ status: 400, body: { code: 160006 } }, false], [{ status: 404, body: { code: 10015, message: WEBHOOK } }, true], [{ status: 400, body: { code: 40067 } }, true],
  ]) {
    answers = [answer];
    const r = await run();
    assert.deepEqual([r.posted, r.waiting, !!r.problem], [0, 2, problem]);
  }
  calls = [];
  answers = [{ status: 200 }, { status: 503 }];
  assert.equal((await run()).posted, 1);
  assert.equal((await run()).posted, 1);
  assert.deepEqual(tracker().map((e) => [e.n, e.id]), [[1, 9], [2, 3]]);
});

test('a post Discord never answered is not posted again, and somebody is told', async () => {
  for (const answer of [new Error(`timed out ${WEBHOOK}`), { status: 500 }, { status: 504 }]) {
    fs.rmSync(file('discord-log.ndjson'), { force: true });
    [calls, answers] = [[], [answer]];
    const r = await run();
    assert.deepEqual([r.posted, r.waiting], [0, 1]);
    assert.match(r.problem, /#UC-1\b/);
    assert.deepEqual(await run(), { posted: 1, waiting: 0, problem: null });
    assert.deepEqual(titles(), ['#UC-1 boss', '#UC-2 My_Name'], 'each sent once, no number used twice');
    assert.deepEqual(tracker().map((e) => [e.n, e.id, e.unsure]), [[1, 9, true], [2, 3, undefined]]);
  }
  put('discord-log.ndjson', tracker().filter((e) => !e.unsure)); // it was not in the forum after all
  calls = [];
  await run();
  assert.deepEqual(titles(), ['#UC-3 boss']);
});

test('one post Discord refuses does not hold up the others', async () => {
  for (const code of [50035, 200001]) {
    fs.rmSync(file('discord-log.ndjson'), { force: true });
    [calls, answers] = [[], [{ status: 400, body: { code } }]];
    const r = await run();
    assert.deepEqual([r.posted, r.waiting], [1, 1]);
    assert.match(r.problem, /player 9 /);
    assert.deepEqual(tracker().map((e) => [e.n, e.id]), [[1, 3]], 'no number is wasted');
  }
  assert.deepEqual(await run(), { posted: 1, waiting: 0, problem: null }, 'accepted later after all');
});

test('damaged files never lead to old entries being posted again', async () => {
  const full = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, t: START, id: 100 + i, u: `name${i}` }));
  put('discord-log.ndjson', full);
  assert.equal((await run()).posted, 2);
  const saved = Object.fromEntries(['discord-log.ndjson', 'discord.json', 'roles.json'].map((f) => [f, fs.readFileSync(file(f), 'utf8')]));
  const log22 = saved['discord-log.ndjson'];
  calls = [];
  for (const [name, bad, why] of [
    ['discord-log.ndjson', '', /lost many/], ['discord-log.ndjson', `${log22.split('\n').slice(0, 16).join('\n')}\n`, /lost many/],
    ['discord.json', '{"star', /discord.json is damaged/], ['roles.json', '[{', /roles.json/],
  ]) {
    fs.writeFileSync(file(name), bad);
    const r = await run();
    assert.match(r.problem, why);
    assert.equal(r.posted, 0);
    fs.writeFileSync(file(name), saved[name]);
  }
  fs.writeFileSync(file('discord-log.ndjson'), log22.slice(0, -15));
  await assert.rejects(run(), /discord-log.ndjson is damaged at line 22/);
  assert.equal(calls.length, 0, 'nothing was sent');

  put('discord-log.ndjson', parse(log22).filter((e) => e.n !== 21)); // removed on purpose
  await run();
  assert.deepEqual(titles(), ['#UC-23 boss']);
});

test('a short rate limit is waited out', async () => {
  answers = [{ status: 429, body: { retry_after: 1.5 } }];
  assert.equal((await run()).posted, 2);
  assert.deepEqual(calls.map((c) => c.method ?? c), ['POST', 'wait 1750', 'POST', 'POST']);
});

test('a very long history still fits in one Discord message', () => {
  const text = chain(Array.from({ length: 200 }, (_, i) => `Twenty_Characters_${i}`));
  assert.ok(text.length < 1520 && text.startsWith('… -> ') && text.endsWith('`Twenty_Characters_199`'));
});

test('a lasting problem is reported once a day, a new or returning one at once', () => {
  put('discord.json', [{ startedAt: START }]);
  const at = (hours, problem) => isNews({ dataDir: dir, problem, now: new Date(Date.parse(START) + hours * 3600e3) });
  assert.equal(at(0, 'broken'), true);
  for (let h = 0.25; h < 24; h += 0.25) assert.equal(at(h, 'broken'), false, `${h} hours`);
  assert.equal(at(24, 'broken'), true);
  assert.equal(at(24.25, 'something else'), true);
  assert.equal(at(24.5, null), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file('discord.json'), 'utf8')), { startedAt: START }, 'fixed: forgotten, the start is kept');
  assert.equal(at(24.75, 'something else'), true);
});
