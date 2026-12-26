/** Username changes to Discord, against a stand-in for Discord. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postUsernameChanges } from '../scripts/discord.mjs';

const TOKEN = 'sEcReT-token_123';
const WEBHOOK = `https://discord.com/api/webhooks/111222333444555666/${TOKEN}`;
const TAG = '1234567890123456789';
const cfg = { discord: { tagId: TAG }, roster: { hideFromRank: 252, hideDividerRoles: true, alwaysShow: [{ id: 9 }] } };
const at = (n) => new Date(Date.UTC(2027, 0, n)).toISOString();
const rename = (n, id, from, u) => ({ t: at(n), type: 'rename', id, u, from });

const tagged = (tagId) => ({ cfg: { ...cfg, discord: { tagId } } });

let dir; let calls; let answers; let lines;
const put = (file, rows) => fs.writeFileSync(path.join(dir, file), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'discord.json'), 'utf8'));
const run = (more = {}) => postUsernameChanges({
  dataDir: dir, cfg, webhook: WEBHOOK, wait: async (ms) => { calls.push(`wait ${ms}`); }, log: (l) => lines.push(l),
  fetcher: async (url, init) => {
    calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    const answer = answers.shift() ?? { status: 200 };
    if (answer instanceof Error) throw answer;
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body ?? {} };
  },
  ...more,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-'));
  [calls, answers, lines] = [[], [], []];
  fs.writeFileSync(path.join(dir, 'roles.json'), JSON.stringify([
    { id: 101, name: 'Security Intern', rank: 1 }, { id: 140, name: 'Security Guard', rank: 40 }, { id: 252, name: 'O5 Council', rank: 252 },
  ]));
  put('members.ndjson', [
    { id: 1, u: 'New_Name', ri: 140, h: [[at(1), 101], [at(3), 140]] }, { id: 2, u: 'council', ri: 252, h: [[at(1), 252]] }, { id: 9, u: 'boss', ri: 252, h: [[at(1), 252]] },
  ]);
  put('events.ndjson', [rename(1, 1, 'Older', 'Old'), { t: at(2), type: 'join', id: 5 }, rename(4, 1, 'Old', 'New_Name')]);
  fs.writeFileSync(path.join(dir, 'discord.json'), JSON.stringify({ handled: 1, lastReference: 94 }));
});
afterEach(() => {
  assert.ok(!lines.join('\n').includes(TOKEN) && !lines.join('\n').includes('webhooks/'), 'the webhook must never be printed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a new change becomes one tagged forum post, once', async () => {
  assert.deepEqual(await run(), { posted: 1, waiting: 0, problem: null });
  assert.equal(calls[0].url, `https://discord.com/api/v10/webhooks/111222333444555666/${TOKEN}?wait=true`);
  assert.deepEqual(calls[0].body, {
    thread_name: 'New_Name',
    applied_tags: [TAG],
    allowed_mentions: { parse: [] },
    content: [
      '**Member:** New\\_Name (1), Security Guard', '▬'.repeat(30), '**Reference ID:** #UC-95', '▬'.repeat(30),
      '**Reason:** Username change: `Old` -> `New_Name`',
    ].join('\n'),
  });
  await run();
  assert.equal(calls.length, 1);
  assert.deepEqual(state(), { handled: 2, lastReference: 95 });
});

test('the first run ever starts quietly', async () => {
  fs.rmSync(path.join(dir, 'discord.json'));
  assert.equal((await run()).posted, 0);
  assert.deepEqual([calls, state()], [[], { handled: 2, lastReference: 2 }]);
});

test('the rank shown is the one held at the time, and hidden accounts use no number', async () => {
  put('events.ndjson', [rename(1, 1, 'a', 'b'), rename(2, 1, 'b', 'c'), rename(4, 2, 'x', 'y'), rename(5, 9, 'p', 'q')]);
  assert.equal((await run()).posted, 2);
  assert.match(calls[0].body.content, /Security Intern\n[^]*#UC-95/);
  assert.match(calls[1].body.content, /q \(9\), O5 Council\n[^]*#UC-96/);
  assert.deepEqual(state(), { handled: 4, lastReference: 96 });
});

test('nothing is lost while something is missing or Discord is down', async () => {
  for (const [more, problem] of [[{ webhook: '' }, false], [tagged(''), false], [tagged('Non-punishment'), true], [{ webhook: `https://evil.example/${TOKEN}` }, true]]) {
    const r = await run(more);
    assert.deepEqual([r.posted, r.waiting, !!r.problem, calls.length], [0, 1, problem, 0]);
  }
  for (const [answer, problem] of [
    [new Error(`fetch failed ${WEBHOOK}`), false], [{ status: 503 }, false], [{ status: 429, body: { retry_after: 900 } }, false],
    [{ status: 404, body: { code: 10015, message: WEBHOOK } }, true], [{ status: 400, body: { code: 40067 } }, true],
  ]) {
    answers = [answer];
    const r = await run();
    assert.deepEqual([r.posted, r.waiting, !!r.problem], [0, 1, problem]);
  }
  assert.equal((await run()).posted, 1);
  assert.equal(state().lastReference, 95);
});

test('a short rate limit is waited out', async () => {
  answers = [{ status: 429, body: { retry_after: 1.5 } }];
  assert.equal((await run()).posted, 1);
  assert.deepEqual(calls.map((c) => c.method ?? c), ['POST', 'wait 1750', 'POST']);
});

test('checking the webhook posts nothing', async () => {
  answers = [{ status: 200, body: { channel_id: '999888777666554321', token: TOKEN } }];
  const r = await run({ checkWebhook: true, ...tagged('') });
  assert.match(lines[0], /channel ending in 4321\.$/);
  assert.deepEqual([calls.map((c) => c.method), r.waiting], [['GET'], 1]);
});

test('a test post is clearly marked and uses no reference number', async () => {
  put('events.ndjson', [rename(1, 1, 'Older', 'Old')]);
  assert.deepEqual(await run({ testPost: true }), { posted: 0, waiting: 0, problem: null });
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.thread_name, /test/);
  assert.deepEqual(calls[0].body.applied_tags, [TAG]);
  assert.match(calls[0].body.content, /#UC-TEST/);
  assert.equal(state().lastReference, 94);
  answers = [{ status: 400, body: { code: 40066 } }];
  assert.match((await run({ testPost: true })).problem, /test post failed: .*moderators/);
});
