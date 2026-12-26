#!/usr/bin/env node
/**
 * Posts new username changes to a Discord forum, one forum post per change.
 *
 *   DISCORD_WEBHOOK            the forum's webhook address, from the encrypted secrets
 *   discord.tagId in config    the number of the tag to put on every post
 *
 * This repository and its run logs are public, so nothing here ever prints the webhook, an address, or a raw error
 * message, which could contain it.
 *
 * data/discord.json remembers how far along the log we are and the last reference
 * number used. It moves on only after Discord accepts a post, so a change that could
 * not be posted is tried again on the next check.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJSON, writeJSON, loadNDJSON } from './lib/store.mjs';
import { buildVisibility } from './lib/timeline.mjs';
import { sleep } from './lib/roblox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINE = '▬'.repeat(30);
const WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([\w-]+)$/;

/** What Discord's error numbers mean here. */
const REASONS = {
  10015: 'the webhook no longer exists',
  10087: 'the forum has no tag with that ID',
  40066: 'the forum only has tags that moderators can set',
  40067: 'the forum requires a tag',
  50027: 'the webhook is not valid',
  220003: 'the webhook belongs to a normal channel, not a forum',
};

/** Characters Discord would read as formatting. */
const plain = (s) => String(s).replace(/[\\_*~`|>]/g, '\\$&');
const code = (s) => `\`${String(s).replace(/`/g, '')}\``;

export function buildPost({ event, roleName, reference, tag }) {
  return {
    thread_name: event.u,
    applied_tags: [tag],
    allowed_mentions: { parse: [] }, // a name can never ping anyone
    content: [
      `**Member:** ${plain(event.u)} (${event.id}), ${plain(roleName)}`,
      LINE,
      `**Reference ID:** #UC-${reference}`,
      LINE,
      `**Reason:** Username change: ${code(event.from)} -> ${code(event.u)}`,
    ].join('\n'),
  };
}

/** Made-up names, clearly marked, and no real reference number. */
export function buildTestPost(tag) {
  const event = { u: 'Example_Username', from: 'Old_Username', id: 0 };
  const post = buildPost({ event, roleName: 'Security Guard', reference: 'TEST', tag });
  return { ...post, thread_name: `${event.u} (test, safe to delete)` };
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
    return { ok: false, why: REASONS[number] || `Discord refused it (${res.status}, code ${number})`, temporary: false };
  }
}

/**
 * @returns {Promise<{posted: number, waiting: number, problem: string|null}>}
 *   `problem` is set when somebody has to fix something.
 */
export async function postUsernameChanges({
  dataDir, cfg, webhook, checkWebhook = false, testPost = false, fetcher = fetch, wait = sleep, log = console.log,
}) {
  const file = path.join(dataDir, 'discord.json');
  const renames = (await loadNDJSON(path.join(dataDir, 'events.ndjson'))).filter((e) => e.type === 'rename');
  const state = readJSON(file);
  if (!state) {
    // First time: start from here instead of posting the whole history.
    writeJSON(file, { handled: renames.length, lastReference: renames.length }, { pretty: true });
    log(`Discord: starting after the ${renames.length} username changes already logged.`);
    return { posted: 0, waiting: 0, problem: null };
  }

  const roles = readJSON(path.join(dataDir, 'roles.json'), []);
  const members = new Map((await loadNDJSON(path.join(dataDir, 'members.ndjson'))).map((m) => [m.id, m]));
  const vis = buildVisibility(roles, cfg.roster);
  const result = { posted: 0, waiting: renames.length - state.handled, problem: null };
  const stop = (why, needsFixing) => {
    log(`Discord: ${why}.${result.waiting ? ` ${result.waiting} username change(s) waiting.` : ''}`);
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

  if (testPost) {
    const sent = await send(fetcher, `${url}?wait=true`, { method: 'POST', body: JSON.stringify(buildTestPost(tagId)) }, wait);
    if (!sent.ok) return stop(`the test post failed: ${sent.why}`, true);
    log('Discord: test post sent.');
  }

  while (state.handled < renames.length) {
    const event = renames[state.handled];
    const held = (members.get(event.id)?.h || []).filter(([t]) => t <= event.t).pop();
    const roleId = held?.[1] ?? members.get(event.id)?.ri;
    // The people the site leaves out are left out here as well.
    if (!vis.isHidden(event.id, roleId)) {
      const role = vis.byId.get(roleId);
      const post = buildPost({
        event, tag: tagId, reference: state.lastReference + 1, roleName: !role || role.isBase ? 'No rank' : role.name,
      });
      const sent = await send(fetcher, `${url}?wait=true`, { method: 'POST', body: JSON.stringify(post) }, wait);
      if (!sent.ok) return stop(sent.why, !sent.temporary);
      state.lastReference++;
      result.posted++;
    }
    state.handled++;
    result.waiting--;
    writeJSON(file, state, { pretty: true });
  }
  log(`Discord: ${result.posted ? `${result.posted} username change(s) posted` : 'no new username changes'}.`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let problem;
  try {
    ({ problem } = await postUsernameChanges({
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
