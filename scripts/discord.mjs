#!/usr/bin/env node
/**
 * Keeps a numbered log of username changes in a Discord forum, one forum post per entry.
 * It starts with everybody in the group who had another username before, and after that
 * adds each new change. People who only ever had one username are not in it.
 *
 *   DISCORD_WEBHOOK      the forum's webhook address, from the encrypted secrets
 *   "discord" in config  the tag's number, and "paused" to hold everything back
 *
 * This repository and its run logs are public, so nothing here ever prints the webhook,
 * an address, or a raw error message, which could contain it.
 *
 * data/discord-log.ndjson is the tracker: one line per entry Discord has accepted, with
 * its number, the person and the username. Whatever is not in it yet gets posted, so
 * nothing is logged twice, and what could not be posted is tried again on the next check.
 * An entry marked "unsure" may or may not be in the forum: Discord never answered. It is not
 * tried again, somebody has to look. Deleting its line makes the next check post it.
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
const MAX_PER_CHECK = 100;
const MAX_REMOVED = 5; // lines somebody may delete from the log at once, to post them again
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

/** Failures where the post certainly never arrived, so trying again can't post it twice. */
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);
const NOT_PROCESSED = new Set([502, 503]); // Discord: "wait a bit and retry"

/** Discord objects to this one post: invalid, or stopped by AutoMod. The others can go on. */
const THIS_POST_ONLY = new Set([50035, 200000, 200001, 240000]);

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

export function buildPost({ names, id, roleName, reference, tag, backlog = false }) {
  const username = names.at(-1);
  return {
    thread_name: username,
    applied_tags: [tag],
    allowed_mentions: { parse: [] }, // a name can never ping anyone
    ...(backlog ? { flags: SILENT } : {}),
    content: [
      `**Member:** ${plain(username)} (${id}), ${plain(roleName)}`,
      LINE,
      `**Reference ID:** #UC-${reference}`,
      LINE,
      `**Reason:** Username Change: ${chain(names)}`,
      ...(backlog ? [NOTE] : []),
    ].join('\n'),
  };
}

/** Made-up names, clearly marked, and no real reference number. */
export function buildTestPost(tag) {
  const post = buildPost({
    names: ['First_Username', 'Second_Username', 'Third_Username'], id: 0, roleName: 'Security Guard', reference: 'TEST', tag, backlog: true,
  });
  return { ...post, thread_name: 'Third_Username (test, safe to delete)' };
}

/** Username changes that are not in the log yet, oldest first. */
export function findChanges({ members, vis, entries, startedAt }) {
  const logged = new Map(entries.map((e) => [e.id, e.u])); // the latest entry wins
  const changes = [];
  for (const m of members) {
    if (m.left || vis.isHidden(m.id, m.ri)) continue; // the same people as on the site
    const last = logged.get(m.id);
    const before = m.names || [];
    if (!before.length || last === m.u) continue;
    const names = [...before.map(([, name]) => name), m.u];
    const t = before.at(-1)[0];
    changes.push({ m, t, names: names.slice(Math.max(0, names.lastIndexOf(last))), backlog: t <= startedAt });
  }
  return changes.sort((a, b) => a.t.localeCompare(b.t) || a.m.id - b.m.id);
}

/**
 * `unsure` means the request may have gone through even though we got no proper answer.
 * @returns {Promise<{ok: true, body: object} | {ok: false, why: string, temporary: boolean, unsure?: boolean, skip?: boolean}>}
 */
async function send(fetcher, url, init, wait) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetcher(url, {
        ...init,
        headers: { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/topics/discord-webhook, 1.0)' },
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      return { ok: false, why: 'Discord could not be reached', temporary: true, unsure: !NEVER_SENT.has(err?.cause?.code) };
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, body };
    if (res.status === 429 && attempt < 5) {
      const seconds = Number(body.retry_after) || 5;
      if (seconds <= 60) { await wait(seconds * 1000 + 250); continue; }
    }
    if (res.status === 429 || res.status >= 500) {
      return { ok: false, why: `Discord is busy (${res.status})`, temporary: true, unsure: res.status >= 500 && !NOT_PROCESSED.has(res.status) };
    }
    const number = Number(body.code) || 0;
    return { ok: false, why: REASONS[number] || `Discord refused it (${res.status}, code ${number})`, temporary: number === 160006, skip: THIS_POST_ONLY.has(number) };
  }
}

/**
 * @returns {Promise<{posted: number, waiting: number, problem: string|null}>}
 *   `problem` is set when somebody has to fix something.
 */
export async function postChanges({
  dataDir, cfg, webhook, checkWebhook = false, testPost = false,
  fetcher = fetch, wait = sleep, log = console.log, now = () => new Date(),
}) {
  const stateFile = path.join(dataDir, 'discord.json');
  const logFile = path.join(dataDir, 'discord-log.ndjson');
  const state = readJSON(stateFile, {});
  const save = (patch) => writeJSON(stateFile, Object.assign(state, patch), { pretty: true });
  const entries = await loadNDJSON(logFile);
  const roles = readJSON(path.join(dataDir, 'roles.json'), []);

  // Any of these would post old entries again, or somebody who should be left out.
  const broken = (entries.length && !state.startedAt && 'discord.json is damaged')
    || ((state.entries ?? 0) - entries.length > MAX_REMOVED && 'discord-log.ndjson lost many entries at once')
    || (!roles.length && 'roles.json is missing or damaged');
  if (broken) {
    log(`Discord: ${broken}. Nothing posted.`);
    return { posted: 0, waiting: 0, problem: broken };
  }
  if (!state.startedAt) save({ startedAt: now().toISOString() });
  if (entries.length !== (state.entries ?? 0)) save({ entries: entries.length });
  const { startedAt } = state;

  const vis = buildVisibility(roles, cfg.roster);
  const changes = findChanges({
    members: await loadNDJSON(path.join(dataDir, 'members.ndjson')), vis, entries, startedAt,
  });
  const result = { posted: 0, waiting: changes.length, problem: null };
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

  if (cfg.discord.paused) return stop('paused in config.json', false);

  let reference = entries.reduce((max, e) => Math.max(max, e.n), 0);
  let logged = entries.length;
  for (const { m, names, backlog } of changes.slice(0, MAX_PER_CHECK)) {
    const role = vis.byId.get(m.ri);
    const sent = await post(buildPost({
      names, backlog, id: m.id, tag: tagId, reference: reference + 1, roleName: !role || role.isBase ? 'No rank' : role.name,
    }));
    if (sent.skip) { // tried again on every check, without holding up the rest
      result.problem = `the entry for player ${m.id} was not accepted: ${sent.why}`;
      continue;
    }
    if (!sent.ok && !sent.unsure) return stop(sent.why, !sent.temporary);
    reference++;
    appendNDJSON(logFile, [{ n: reference, t: now().toISOString(), id: m.id, u: m.u, ...(sent.ok ? {} : { unsure: true }) }]);
    save({ entries: ++logged });
    result.waiting--;
    if (sent.unsure) return stop(`no answer about #UC-${reference}, so check whether it is in the forum`, true);
    result.posted++;
  }
  log(`Discord: ${result.posted} posted, ${result.waiting} waiting for a later check.`);
  return result;
}

/**
 * Every reported problem fails the run, and GitHub emails about each failed run. So the
 * same problem is reported once a day, however often the group is checked.
 */
export function isNews({ dataDir, problem, now = new Date() }) {
  const file = path.join(dataDir, 'discord.json');
  const { reported, ...state } = readJSON(file, {});
  if (!problem) {
    if (reported) writeJSON(file, state, { pretty: true });
    return false;
  }
  if (reported?.problem === problem && now - Date.parse(reported.at) < 24 * 3600e3) return false;
  writeJSON(file, { ...state, reported: { problem, at: now.toISOString() } }, { pretty: true });
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = process.env.RGS_DATA_DIR || path.join(ROOT, 'data');
  const testPost = process.env.DISCORD_TEST_POST === 'true';
  // Somebody is watching, as opposed to one of the many timed checks.
  const watched = testPost || process.env.GITHUB_EVENT_NAME === 'push';
  let problem;
  try {
    ({ problem } = await postChanges({
      dataDir,
      cfg: readJSON(path.join(ROOT, 'config.json')), // no fallback: it says who to leave out
      webhook: process.env.DISCORD_WEBHOOK,
      checkWebhook: watched,
      testPost,
    }));
  } catch (err) {
    problem = err.damagedFile ? err.message : 'something unexpected went wrong in scripts/discord.mjs';
    console.log(`Discord: ${problem}.`);
  }
  // The workflow publishes the site first and reports the problem afterwards.
  const news = isNews({ dataDir, problem });
  if (problem && (news || watched) && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `problem=${problem}\n`);
}
