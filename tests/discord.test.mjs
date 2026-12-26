/** The username log on Discord, against a stand-in for Discord. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postEntries, chain } from '../scripts/discord.mjs';

const TOKEN = 'sEcReT-token_123';
const WEBHOOK = `https://discord.com/api/webhooks/111222333444555666/${TOKEN}`;
const TAG = '1234567890123456789';
const LINE = '▬'.repeat(30);
const START = '2027-01-10T00:00:00.000Z';
const roster = { hideFromRank: 252, hideDividerRoles: true, alwaysShow: [{ id: 9 }] };
const setup = (list = {}, tagId = TAG) => ({ discord: { tagId, list }, roster });

let dir; let calls; let answers; let lines; let clock;
const file = (name) => path.join(dir, name);
const put = (name, rows) => fs.writeFileSync(file(name), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const tracker = () => (fs.existsSync(file('discord-log.ndjson'))
  ? fs.readFileSync(file('discord-log.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.body);
const titles = () => posts().map((p) => `${p.content.match(/#UC-\w+/)[0]} ${p.thread_name}`);
const run = (more = {}) => postEntries({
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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-'));
  [calls, answers, lines] = [[], [], []];
  clock = Date.parse('2027-01-11T00:00:00Z');
  fs.writeFileSync(file('roles.json'), JSON.stringify([
    { id: 101, name: 'Security Intern', rank: 1 }, { id: 140, name: 'Security Guard', rank: 40 }, { id: 252, name: 'O5 Council', rank: 252 },
  ]));
  fs.writeFileSync(file('discord.json'), JSON.stringify({ startedAt: START }));
  put('members.ndjson', [
    person(1, 'zed'), person(2, 'council', 252), person(3, 'My_Name', 140, [[START, 'First'], [START, 'Middle']]),
    { ...person(4, 'gone'), left: START }, person(5, 'Abe'), person(9, 'boss', 252),
  ]);
  put('events.ndjson', []);
});
afterEach(() => {
  assert.ok(!lines.join('\n').includes(TOKEN) && !lines.join('\n').includes('webhooks/'), 'the webhook must never be printed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the list: everybody once, top rank first, hidden accounts and leavers left out', async () => {
  assert.deepEqual(await run(), { posted: 4, waiting: 0, problem: null });
  assert.deepEqual(titles(), ['#UC-1 boss', '#UC-2 My_Name', '#UC-3 Abe', '#UC-4 zed']);
  assert.equal(calls[1].url, `https://discord.com/api/v10/webhooks/111222333444555666/${TOKEN}?wait=true`);
  assert.deepEqual(posts()[1], {
    thread_name: 'My_Name',
    applied_tags: [TAG],
    allowed_mentions: { parse: [] },
    flags: 4096,
    content: [
      '**Member:** My\\_Name (3), Security Guard', LINE, '**Reference ID:** #UC-2', LINE,
      '**Reason:** Username log: `First` -> `Middle` -> `My_Name`',
      '-# Note: these entries are for everybody in the group currently and do not represent a live update',
    ].join('\n'),
  });
  await run();
  assert.equal(posts().length, 4, 'a second check posts nothing again');
  assert.deepEqual(tracker()[1], { n: 2, t: '2027-01-11T00:00:00.000Z', kind: 'list', id: 3, u: 'My_Name' });
});

test('joins and new usernames come first, carry on the count and have no note', async () => {
  put('discord-log.ndjson', [{ n: 7, t: START, kind: 'list', id: 3, u: 'My_Name' }, { n: 8, t: START, kind: 'list', id: 9, u: 'boss' }]);
  put('members.ndjson', [
    person(1, 'zed'), person(3, 'Newest', 140, [[START, 'Middle'], [START, 'My_Name'], [START, 'Newer']]), person(6, 'fresh', 101, [[START, 'old_fresh']]), person(9, 'boss', 252),
  ]);
  put('events.ndjson', [
    { t: '2027-01-10T01:00:00.000Z', type: 'join', id: 6 }, { t: '2027-01-10T02:00:00.000Z', type: 'rename', id: 3 },
    { t: '2027-01-10T03:00:00.000Z', type: 'rejoin', id: 9 }, // already logged under the same name
  ]);
  await run();
  assert.deepEqual(titles(), ['#UC-9 fresh', '#UC-10 Newest', '#UC-11 zed']);
  assert.match(posts()[0].content, /\*\*Reason:\*\* Joined the group: `old_fresh` -> `fresh`$/);
  assert.match(posts()[1].content, /\*\*Reason:\*\* Username change: `My_Name` -> `Newer` -> `Newest`$/);
  assert.equal(posts()[0].flags, undefined);
});

test('the list keeps to its pace and can be paused', async () => {
  assert.equal((await run({ cfg: setup({ stopAfter: 0 }) })).posted, 0);
  assert.equal((await run({ cfg: setup({ perCheck: 1, perDay: 3 }) })).posted, 1);
  assert.equal((await run({ cfg: setup({ perCheck: 9, perDay: 3 }) })).posted, 2);
  clock += 23 * 3600e3;
  assert.equal((await run({ cfg: setup({ perCheck: 9, perDay: 3 }) })).posted, 0);
  clock += 2 * 3600e3;
  assert.deepEqual(await run({ cfg: setup({ perCheck: 9, perDay: 3 }) }), { posted: 1, waiting: 0, problem: null });
});

test('nothing is lost or repeated while something is missing or Discord is down', async () => {
  for (const [more, problem] of [
    [{ webhook: '' }, false], [{ cfg: setup({}, '') }, false], [{ cfg: setup({}, 'Non-punishment') }, true], [{ webhook: `https://evil.example/${TOKEN}` }, true],
  ]) {
    const r = await run(more);
    assert.deepEqual([r.posted, r.waiting, !!r.problem, calls.length], [0, 4, problem, 0]);
  }
  for (const [answer, problem] of [
    [new Error(`fetch failed ${WEBHOOK}`), false], [{ status: 503 }, false], [{ status: 429, body: { retry_after: 900 } }, false],
    [{ status: 400, body: { code: 160006 } }, false], [{ status: 404, body: { code: 10015, message: WEBHOOK } }, true], [{ status: 400, body: { code: 40067 } }, true],
  ]) {
    answers = [answer];
    const r = await run();
    assert.deepEqual([r.posted, r.waiting, !!r.problem], [0, 4, problem]);
  }
  calls = [];
  answers = [{ status: 200 }, { status: 200 }, { status: 503 }];
  assert.equal((await run()).posted, 2);
  assert.equal((await run()).posted, 2);
  assert.deepEqual(tracker().map((e) => [e.n, e.id]), [[1, 9], [2, 3], [3, 5], [4, 1]]);
});

test('a short rate limit is waited out', async () => {
  answers = [{ status: 429, body: { retry_after: 1.5 } }];
  assert.equal((await run({ cfg: setup({ perCheck: 1 }) })).posted, 1);
  assert.deepEqual(calls.map((c) => c.method ?? c), ['POST', 'wait 1750', 'POST']);
});

test('checking the webhook and sending a test post leave the log alone', async () => {
  answers = [{ status: 200, body: { channel_id: '999888777666554321', token: TOKEN } }];
  await run({ checkWebhook: true, testPost: true, cfg: setup({ stopAfter: 0 }) });
  assert.match(lines[0], /channel ending in 4321\.$/);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'POST']);
  assert.match(posts()[0].thread_name, /test/);
  assert.match(posts()[0].content, /#UC-TEST/);
  assert.deepEqual(tracker(), []);
});

test('a very long history still fits in one Discord message', () => {
  const text = chain(Array.from({ length: 200 }, (_, i) => `Twenty_Characters_${i}`));
  assert.ok(text.length < 1520 && text.startsWith('… -> ') && text.endsWith('`Twenty_Characters_199`'));
});
