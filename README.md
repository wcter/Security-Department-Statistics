# SCPF Security Department statistics

A website showing who joined, left and got promoted in the
[SCPF Security Department](https://www.roblox.com/communities/4606666/SCPF-Security-Department) Roblox group.

| Page | What it answers |
|---|---|
| **Overview** | Is the department growing, who climbed the most, and how did each month go? **Copy summary** gives you a message ready for Discord |
| **Activity** | Every join, departure, promotion, demotion and name change, by day |
| **Members** | Who is in the department, at what rank, and for how long? Searching also finds people who left, and the list downloads as a spreadsheet file |
| **Ranks** | How long does each rank take, what happens to the people in it, what becomes of new recruits, and who comes back after leaving? |

Search, filters and the period are in the address bar, so any view can be shared as a link. Click a person anywhere to see their full history, or press `/` on any page to search.

## Who is counted

Security Intern through Chief of Security, plus wcter. This is set in `config.json`:

```json
"roster": {
  "hideFromRank": 252,
  "hideDividerRoles": true,
  "alwaysShow": [{ "id": 674166621, "username": "wcter" }]
}
```

- `hideFromRank`: this rank number and everything above it is left out (O5 Council is 252).
- `hideDividerRoles`: leaves out roles made only of punctuation, like `--------------------`.
- `alwaysShow`: people shown whatever their rank. The `id` is what counts; the name is only a reminder.

## Where the data comes from

Roblox shows who holds which rank right now, and no history. So a collector reads the roster regularly, compares it with last time, and logs the differences. A few things follow from that:

- Times are when a change was **noticed**, which can be a while after it happened.
- For anyone already in the group when tracking began on 5 August 2026, the site says "before" or "140+ days", because the real start is unknown.
- Profile pictures are looked up again every three days, so a new outfit can take a while to show.
- Someone promoted twice between two checks shows up as one promotion.
- "Promoted back to" means someone was dropped two or more ranks and then put straight back. It counts as a promotion, but not as a climb or towards typical waits.
- "What happens to new recruits" only follows people who joined after tracking began. Each day on it counts those who joined at least that long ago, and it stops where fewer than a quarter of them have got that far.

### How often it checks

A GitHub workflow asks to run every 15 minutes, but GitHub skips most scheduled runs: on its own that comes to about 4 checks a day. An outside timer can start the same workflow on time, and GitHub's own schedule stays on as a backup. To check right now, open **Actions, Collect group snapshot, Run workflow**.

Someone counts as gone after being missing for at least two checks in a row and at least an hour (`leaveGracePeriod` and `leaveGraceMinutes` in `config.json`), so a short Roblox glitch does not look like people leaving.

Blank usernames are ignored, and so is about 5% of the group or more being renamed in one check (`maxRenamesPerCheck` under `tracking` changes that limit), because every name change becomes a Discord post.

A check that finds nothing new commits nothing, apart from an hourly "still alive" update. The site shows when the group was last checked, and says so when that is more than 6 hours ago.

### Username changes on Discord

A Discord forum gets one numbered post per username change: `#UC-1`, `#UC-2` and so on. It starts with everybody in the group who had another username since the tracker began, and after that adds each new change. People who only ever had one username are not in it.

`data/discord-log.ndjson` records every entry Discord accepted. Whatever is not in it yet gets posted, so nothing is logged twice, and what could not be posted is tried again on the next check.

If Discord gives no answer, a post may or may not have arrived. It is then marked `"unsure": true` instead of being posted again, and you get an email with its number. If it is not in the forum, delete its line from `data/discord-log.ndjson` and the next check posts it. If more than five lines disappear at once, nothing is posted until they are back, because that looks like a damaged file.

It needs:

- The webhook: a repository secret named `DISCORD_WEBHOOK`, under **Settings, Secrets and variables, Actions**. Never put it in a file here.
- `discord` in `config.json`: the tag's number (`tagId`, not secret). Set `paused` to `true` to hold everything back.

To see what a post looks like, use **Actions, Collect group snapshot, Run workflow** and tick the test post box. If something needs your attention, the run fails after publishing the site, and GitHub emails you. The same problem is reported once a day at most.

### If a data file gets damaged

The check stops, the site stays as it was, and GitHub emails you which file and line. Nothing is lost: open the file on GitHub, choose **History**, and put the last good version back. The next check catches up from there.

### Known mistakes in the raw log

Until December 2026 the collector hit Roblox's request limit and logged everyone in the ranks it could not read as "demoted to Member", then "promoted" back. It also flipped people who hold two roles between them. The collector no longer does either. The old entries are still in `data/`, and `scripts/lib/timeline.mjs` filters them out each time the site is built.

## Files

```
config.json                 who is counted, how fast to ask Roblox
data/                       the raw log, written by the collector
docs/                       the website (GitHub Pages serves this folder)
  stats/                    generated from data/ by the build
  assets/js/model.js        every number on the site is calculated here
scripts/collect.mjs         reads the roster and logs changes
scripts/discord.mjs         posts username changes to Discord
scripts/build.mjs           cleans the log and writes docs/stats/
```

## Working on it

Needs Node 20 or newer and nothing else.

```bash
npm test          # collector, Discord, cleaning and calculations
npm run build     # regenerate docs/stats/ from data/
npm run serve     # preview at http://localhost:8080
npm run collect   # one real check against Roblox, about 80 seconds
```
