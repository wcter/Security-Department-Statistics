#!/usr/bin/env node
/**
 * Keeps a numbered username log in a Discord forum, one forum post per entry:
 *
 *   list     everybody who was in the group when the log started, posted a few at a time
 *   join     somebody who joined since then
 *   change   somebody whose username changed
 *
 *   DISCORD_WEBHOOK      the forum's webhook address, from the encrypted secrets
 *   "discord" in config  the tag's number, and how fast the list is posted
 *
 * This repository and its run logs are public, so nothing here ever prints the webhook,
 * an address, or a raw error message, which could contain it.
 *
 * data/discord-log.ndjson is the tracker: one line per entry Discord has accepted, with
 * its number, the person and the username. Whatever is not in it yet gets posted, so
 * nothing is logged twice, and what could not be posted is tried again on the next check.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJSON, writeJSON, loadNDJSON, appendNDJSON } from './lib/store.mjs';
import { buildVisibility } from './lib/timeline.mjs';
import { sleep } from './lib/roblox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINE = '▬'.repeat(30);
const NOTE = '-# Note: these entries are for everybody in the group currently and do not represent a live update';
const SILENT = 1 << 12; // no push or desktop notification
const LIVE_PER_CHECK = 50;
const DAY = 24 * 60 * 60 * 1000;
const WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([\w-]+)$/;

/** What Discord's error numbers mean here. */
const REASONS = {
  10015: 'the webhook no longer exists',
  10087: 'the forum has no tag with that ID',
  40066: 'the forum only has tags that moderators can set',
  40067: 'the forum requires a tag',
  50027: 'the webhook is not valid',
  160006: 'the server has too many active posts right now',
  220003: 'the webhook belongs to a normal channel, not a forum',
};

/** Characters Discord would read as formatting. */
const plain = (s) => String(s).replace(/[\\_*~`|>]/g, '\\$&');
const code = (s) => `\`${String(s).replace(/`/g, '')}\``;

/** `a` -> `b` -> `c`, oldest first. Very long histories lose their oldest names. */
export function chain(names, room = 1500) {
  const list = names.filter((n, i) => n && n !== names[i - 1]).map(code);
  let dropped = false;
  while (list.length > 2 && list.join(' -> ').length > room) { list.shift(); dropped = true; }
  return `${dropped ? '… -> ' : ''}${list.join(' -> ')}`;
}

export function buildPost({ kind, names, id, roleName, reference, tag }) {
  const username = names.at(-1);
  const reason = {
    list: `Username log: ${chain(names)}`,
    join: `Joined the group: ${chain(names)}`,
    change: `Username change: ${chain(names)}`,
  }[kind];
  return {
    thread_name: username,
    applied_tags: [tag],
    allowed_mentions: { parse: [] }, // a name can never ping anyone
    ...(kind === 'list' ? { flags: SILENT } : {}),
    content: [
      `**Member:** ${plain(username)} (${id}), ${plain(roleName)}`,
      LINE,
      `**Reference ID:** #UC-${reference}`,
      LINE,
      `**Reason:** ${reason}`,
      ...(kind === 'list' ? [NOTE] : []),
    ].join('\n'),
  };
}

/** Made-up names, clearly marked, and no real reference number. */
export function buildTestPost(tag) {
  const post = buildPost({
    kind: 'change', names: ['Old_Username', 'Example_Username'], id: 0, roleName: 'Security Guard', reference: 'TEST', tag,
  });
  return { ...post, thread_name: 'Example_Username (test, safe to delete)' };
}

/** What is not in the log yet: news first, oldest first, then the list from the top rank down. */
export function findEntries({ members, events, vis, entries, startedAt }) {
  const logged = new Map(entries.map((e) => [e.id, e.u])); // the latest entry wins
  const joined = new Map();
  const renamed = new Map();
  for (const e of events) {
    if (e.t <= startedAt) continue;
    if (e.type === 'join' || e.type === 'rejoin') joined.set(e.id, e.t);
    if (e.type === 'rename') renamed.set(e.id, e.t);
  }
  const news = [];
  const list = [];
  for (const m of members) {
    if (m.left || vis.isHidden(m.id, m.ri)) continue; // the same people as on the site
    // Every username seen since the tracker started. Roblox no longer shares older ones.
    const known = [...(m.names || []).map(([, name]) => name), m.u];
    if (logged.has(m.id)) {
      const last = logged.get(m.id);
      if (last === m.u) continue;
      const from = known.lastIndexOf(last);
      news.push({ kind: 'change', m, t: renamed.get(m.id) || '', names: from < 0 ? [last, m.u] : known.slice(from) });
    } else if (joined.has(m.id)) news.push({ kind: 'join', m, t: joined.get(m.id), names: known });
    else if (renamed.has(m.id)) news.push({ kind: 'change', m, t: renamed.get(m.id), names: known });
    else list.push({ kind: 'list', m, names: known });
  }
  const rank = (e) => vis.byId.get(e.m.ri)?.rank ?? 0;
  news.sort((a, b) => a.t.localeCompare(b.t) || a.m.id - b.m.id);
  list.sort((a, b) => rank(b) - rank(a) || a.m.u.toLowerCase().localeCompare(b.m.u.toLowerCase()) || a.m.id - b.m.id);
  return { news, list };
}

/** @returns {Promise<{ok: true, body: object} | {ok: false, why: string, temporary: boolean}>} */
async function send(fetcher, url, init, wait) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetcher(url, {
        ...init,
        headers: { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/topics/discord-webhook, 1.0)' },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      // It may or may not have arrived, so don't risk posting twice in a row.
      return { ok: false, why: 'Discord could not be reached', temporary: true };
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, body };
    if (res.status === 429 && attempt < 5) {
      const seconds = Number(body.retry_after) || 5;
      if (seconds <= 60) { await wait(seconds * 1000 + 250); continue; }
    }
    if (res.status === 429 || res.status >= 500) return { ok: false, why: `Discord is busy (${res.status})`, temporary: true };
    const number = Number(body.code) || 0;
    return { ok: false, why: REASONS[number] || `Discord refused it (${res.status}, code ${number})`, temporary: number === 160006 };
  }
}

/**
 * @returns {Promise<{posted: number, waiting: number, problem: string|null}>}
 *   `problem` is set when somebody has to fix something.
 */
export async function postEntries({
  dataDir, cfg, webhook, checkWebhook = false, testPost = false,
  fetcher = fetch, wait = sleep, log = console.log, now = () => new Date(),
}) {
  const stateFile = path.join(dataDir, 'discord.json');
  const logFile = path.join(dataDir, 'discord-log.ndjson');
  let { startedAt } = readJSON(stateFile, {});
  if (!startedAt) {
    startedAt = now().toISOString();
    writeJSON(stateFile, { startedAt }, { pretty: true });
  }

  const entries = await loadNDJSON(logFile);
  const vis = buildVisibility(readJSON(path.join(dataDir, 'roles.json'), []), cfg.roster);
  const { news, list } = findEntries({
    members: await loadNDJSON(path.join(dataDir, 'members.ndjson')),
    events: await loadNDJSON(path.join(dataDir, 'events.ndjson')),
    vis, entries, startedAt,
  });
  const result = { posted: 0, waiting: news.length + list.length, problem: null };
  const stop = (why, needsFixing) => {
    log(`Discord: ${why}. ${result.posted} posted, ${result.waiting} waiting.`);
    if (needsFixing) result.problem = why;
    return result;
  };

  const address = WEBHOOK.exec(String(webhook || '').trim());
  if (!webhook?.trim()) return stop('no webhook is set up', false);
  if (!address) return stop('the DISCORD_WEBHOOK secret is not a Discord webhook address', true);
  const url = `https://discord.com/api/v10/webhooks/${address[1]}/${address[2]}`;

  if (checkWebhook) {
    const check = await send(fetcher, url, { method: 'GET' }, wait); // looks, posts nothing
    if (!check.ok) return stop(check.why, !check.temporary);
    // The last digits are enough to tell forums apart.
    log(`Discord: the webhook works, for the channel ending in ${String(check.body?.channel_id ?? '????').slice(-4)}.`);
  }

  const tagId = String(cfg.discord?.tagId || '').trim();
  if (!tagId) return stop('waiting for discord.tagId in config.json', false);
  if (!/^\d{15,21}$/.test(tagId)) return stop('discord.tagId in config.json should be a long number in quotes', true);

  const post = (body) => send(fetcher, `${url}?wait=true`, { method: 'POST', body: JSON.stringify(body) }, wait);
  if (testPost) {
    const sent = await post(buildTestPost(tagId));
    if (!sent.ok) return stop(`the test post failed: ${sent.why}`, true);
    log('Discord: test post sent.');
  }

  // Discord limits how many posts can be active in a server at once. Filling that up would
  // keep everybody else from posting, so the list goes out slowly.
  const { perCheck = 40, perDay = 120, stopAfter = null } = cfg.discord?.list || {};
  const listed = entries.filter((e) => e.kind === 'list');
  const today = listed.filter((e) => now() - Date.parse(e.t) < DAY).length;
  const room = Math.max(0, Math.min(perCheck, perDay - today, stopAfter === null ? Infinity : stopAfter - listed.length));

  let reference = entries.reduce((max, e) => Math.max(max, e.n), 0);
  for (const entry of [...news.slice(0, LIVE_PER_CHECK), ...list.slice(0, room)]) {
    const { kind, m, names } = entry;
    const role = vis.byId.get(m.ri);
    const sent = await post(buildPost({
      kind, names, id: m.id, tag: tagId, reference: reference + 1, roleName: !role || role.isBase ? 'No rank' : role.name,
    }));
    if (!sent.ok) return stop(sent.why, !sent.temporary);
    reference++;
    appendNDJSON(logFile, [{ n: reference, t: now().toISOString(), kind, id: m.id, u: m.u }]);
    result.posted++;
    result.waiting--;
  }
  log(`Discord: ${result.posted} posted, ${result.waiting} waiting for a later check.`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let problem;
  try {
    ({ problem } = await postEntries({
      dataDir: process.env.RGS_DATA_DIR || path.join(ROOT, 'data'),
      cfg: readJSON(path.join(ROOT, 'config.json'), {}),
      webhook: process.env.DISCORD_WEBHOOK,
      checkWebhook: process.env.GITHUB_EVENT_NAME !== 'schedule',
      testPost: process.env.DISCORD_TEST_POST === 'true',
    }));
  } catch {
    problem = 'something unexpected went wrong in scripts/discord.mjs';
    console.log(`Discord: ${problem}.`);
  }
  // The workflow publishes the site first and reports the problem afterwards.
  if (problem && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `problem=${problem}\n`);
}
