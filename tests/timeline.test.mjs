/** Cleaning, visibility and the numbers on the site. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPayloads } from '../scripts/build.mjs';
import { buildVisibility, cleanTimeline, GONE } from '../scripts/lib/timeline.mjs';
import * as model from '../docs/assets/js/model.js';

const ROLES = [
  { id: 100, name: 'Member', rank: 1, isBase: true },
  { id: 101, name: 'Security Intern', rank: 1 },
  { id: 120, name: 'Security Cadet', rank: 20 },
  { id: 140, name: 'Security Guard', rank: 40 },
  { id: 180, name: 'Chief of Security', rank: 180 },
  { id: 185, name: '--------------------', rank: 185 },
  { id: 252, name: 'O5 Council', rank: 252 },
  { id: 253, name: 'Overseer', rank: 253 },
  { id: 255, name: 'The Administrator', rank: 255 },
];
const MEMBER = 100, INTERN = 101, CADET = 120, GUARD = 140, CHIEF = 180, DIVIDER = 185, O5 = 252, OVERSEER = 253, ADMIN = 255;
const WCTER = 42;
const cfg = { roster: { hideFromRank: 252, hideDividerRoles: true, alwaysShow: [{ id: WCTER }] } };
const vis = buildVisibility(ROLES, cfg.roster);

const T0 = 1_800_000_000;
const at = (d) => new Date((T0 + d * 86400) * 1000).toISOString();
const person = (id, ...h) => ({ id, u: `u${id}`, d: `u${id}`, h: h.map(([d, r]) => [at(d), r]), left: null });
const clean = (m, leaves = []) => cleanTimeline(m, leaves.map(at), vis)?.map(([t, r]) => [(t - T0) / 86400, r]) ?? null;

test('council, administrator and divider accounts are left out, wcter is not', () => {
  assert.equal(clean(person(1, [0, O5])), null);
  assert.equal(clean(person(2, [0, OVERSEER], [1, O5], [2, OVERSEER])), null);
  assert.equal(clean(person(3, [0, ADMIN])), null);
  assert.equal(clean(person(4, [0, DIVIDER], [5, MEMBER], [6, DIVIDER])), null);
  assert.deepEqual(clean(person(WCTER, [0, CHIEF], [50, OVERSEER])), [[0, CHIEF], [50, OVERSEER]]);
});

test('fake "demoted to Member" spells disappear', () => {
  assert.deepEqual(clean(person(WCTER, [0, OVERSEER], [5, MEMBER], [5.5, OVERSEER], [9, MEMBER], [11, OVERSEER])), [[0, OVERSEER]]);
  assert.deepEqual(clean(person(5, [0, CADET], [5, MEMBER], [5.5, GUARD])), [[0, CADET], [5.5, GUARD]]);
});

test('a join first seen as Member keeps its time and gains the real role', () => {
  assert.deepEqual(clean(person(5, [3, MEMBER], [3.3, INTERN])), [[3, INTERN]]);
});

test('constant flipping between two roles settles on the higher one', () => {
  const flips = [[0, CADET], [10, INTERN], [17, GUARD], [17.3, INTERN], [24, GUARD], [24.3, INTERN], [30, GUARD]];
  assert.deepEqual(clean(person(5, ...flips)), [[0, CADET], [10, GUARD]]);
  assert.deepEqual(clean(person(5, ...flips, [90, INTERN])), [[0, CADET], [10, GUARD], [90, INTERN]], 'a real demotion afterwards shows');
  assert.deepEqual(clean(person(5, ...flips, [90, CADET])), [[0, CADET], [10, GUARD], [90, CADET]]);
});

test('real demotions, departures and returns survive', () => {
  assert.deepEqual(clean(person(5, [0, GUARD], [10, INTERN], [14, GUARD])), [[0, GUARD], [10, INTERN], [14, GUARD]]);
  assert.deepEqual(clean(person(5, [0, GUARD], [30, INTERN]), [20]), [[0, GUARD], [20, GONE], [30, INTERN]]);
});

test('counts, headcount and rank stats agree with the timelines', () => {
  const members = [
    { ...person(1, [0, GUARD]), boot: true },
    person(2, [1, INTERN], [4, CADET]),
    { ...person(3, [2, INTERN]), left: at(6) },
    person(8, [2, O5]),
  ];
  const { members: rows, status } = buildPayloads({
    cfg, group: null, roles: ROLES, members, status: { checkedAt: at(40), complete: true },
    events: [{ type: 'leave', id: 3, t: at(6) }], snapshots: [{ t: at(0) }],
  });
  assert.equal(status.hiddenPeople, 1);
  assert.ok(!status.roles.some((r) => /O5|Admin|Overseer|---|No rank/.test(r.name)));

  const people = model.decodeMembers({ members: rows });
  const now = status.checkedAt;
  const events = model.buildEvents(people);
  assert.deepEqual(events.map((e) => e.type), ['leave', 'promote', 'join', 'join']);
  assert.deepEqual(model.countChanges(events, T0), { joined: 2, left: 1, promoted: 1, demoted: 0 });
  assert.deepEqual(model.headcountAt(people, [T0, T0 + 3 * 86400, now]), [1, 3, 2]);
  assert.deepEqual(model.buildRankStats(people, status.roles, now).map((s) => s.people), [0, 1, 1, 0]);
  assert.deepEqual(model.rankSizesAt(people, status.roles, [T0, T0 + 3 * 86400, now]), [[0, 2, 0], [0, 0, 1], [1, 1, 1], [0, 0, 0]]);
  const described = people.map((m) => model.describeMember(m, now));
  const months = model.buildMonths(events, described, T0, now);
  assert.equal(months[0].people, described.filter((m) => m.present).length);
  for (const key of ['joined', 'left', 'promoted', 'demoted']) {
    assert.equal(months.reduce((sum, m) => sum + m[key], 0), model.countChanges(events, T0)[key], key);
  }
  const recruits = model.buildRecruitStats(people, status.roles, now);
  assert.deepEqual([recruits.total, recruits.promoted, recruits.left, recruits.waiting], [2, 1, 1, 0]);
  assert.deepEqual(recruits.reached, [2, 1, 0, 0]);
});

test('climbers count net ranks gained within the period', () => {
  const person = (id, preexisting, history) => model.describeMember({ id, username: `u${id}`, displayName: '', preexisting, history, names: [] }, 1000);
  const climbers = model.buildClimbers([
    person(1, true, [[0, 1], [50, 2], [200, 3], [300, 5]]), // 2 to 5 since t=100
    person(2, false, [[150, 0], [200, 2], [300, 1]]), // joined inside: 0 to 1
    person(3, true, [[0, 4]]), // never moved
    person(4, true, [[0, 0], [200, 4], [300, model.GONE]]), // left
    person(5, true, [[0, 3], [200, model.GONE], [300, 0], [400, 1]]), // came back lower
    person(6, true, [[0, 4], [200, 3]]), // demoted
    person(7, true, [[0, 4], [50, 0], [200, 4]]), // got an old rank back
  ], 100);
  assert.deepEqual(climbers.map((c) => [c.member.id, c.from, c.to, c.ranks, c.took]), [[1, 2, 5, 3, 250], [5, 0, 1, 1, 100], [2, 0, 1, 1, 150]]);
});

test('getting an old rank back is told apart from an ordinary promotion', () => {
  const m = { id: 1, username: 'u', displayName: '', preexisting: true, history: [[0, 4], [50, 0], [200, 4], [300, 5]], names: [] };
  assert.deepEqual(model.buildEvents([m]).map((e) => [e.type, e.back]), [['promote', false], ['promote', true], ['demote', false]]);
  const oneStep = { ...m, history: [[0, 4], [50, 3], [200, 4]] };
  assert.equal(model.buildEvents([oneStep])[0].back, false);
});

test('recruits are grouped by the month they joined', () => {
  const at = (month, day) => new Date(2027, month, day).getTime() / 1000;
  const person = (history, preexisting = false) => ({ preexisting, history });
  assert.deepEqual(model.buildCohorts([
    person([[at(0, 5), 0], [at(1, 5), 2]]),
    person([[at(0, 31), 0], [at(1, 5), model.GONE]]),
    person([[at(1, 1), 1]]),
    person([[at(0, 1), 3]], true),
  ]).map(({ from, ...c }) => c), [
    { joined: 1, here: 1, promoted: 0, best: 1, wait: null },
    { joined: 2, here: 1, promoted: 1, best: 2, wait: null },
  ]);
});

test('bars cover the period exactly, so they add up to the totals', () => {
  const now = Date.UTC(2026, 11, 23, 22) / 1000;
  for (const days of [7, 30, 90, 0]) {
    const period = model.buildPeriod(days, now, now - 140 * 86400);
    const bins = model.buildBins(period);
    assert.equal(bins[bins.length - 1].to, now);
    assert.ok(bins[0].from <= period.from);
    bins.forEach((b, i) => i && assert.equal(b.from, bins[i - 1].to));
    assert.equal(bins.reduce((n, b) => n + b.days, 0), period.days);
  }
  assert.ok(model.buildPeriod(30, now, now - 140 * 86400).previous);
  assert.equal(model.buildPeriod(90, now, now - 140 * 86400).previous, null);
});

test('the real data has no council, no divider, and keeps wcter at their real role', () => {
  const read = (f) => fs.readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8');
  const lines = (f) => read(f).trim().split('\n').map((l) => JSON.parse(l));
  const realCfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const members = lines('members.ndjson');
  const roles = JSON.parse(read('roles.json'));
  const out = buildPayloads({
    cfg: realCfg, group: null, roles, members, status: null, events: lines('events.ndjson'), snapshots: lines('snapshots.ndjson'),
  });
  const shown = new Set(out.members.map((m) => m[0]));
  const rankOf = new Map(roles.map((r) => [r.id, r.rank]));
  const leaked = members.filter((m) => rankOf.get(m.ri) >= 252 && shown.has(m.id)).map((m) => m.u);
  assert.deepEqual(leaked, ['wcter'].filter((u) => leaked.includes(u)));
  assert.ok(!out.status.roles.some((r) => /O5|Chairman|Administrator|^-+$/.test(r.name)));
  const raw = members.find((m) => m.u === 'wcter');
  const wcter = model.describeMember(model.decodeMembers(out).find((m) => m.id === raw.id), out.status.checkedAt);
  assert.equal(out.status.roles[wcter.role].name, roles.find((r) => r.id === raw.ri).name);
});
