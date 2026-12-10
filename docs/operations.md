# Operations

The iMessage, launchd and dashboard steps below have been run on a Mac mini (macOS, Homebrew
Node). The Keychain steps have not; `.env` is what the Mac uses today. Read each command before
running it.

## Install

```bash
# Recommended location: outside anything OpenClaw manages
mkdir -p ~/dev && cd ~/dev
# put the repository here (git clone, or unzip), then:
cd homepilot
node --version          # must be 22.13 or newer
npm install
npm run check           # typecheck and tests
cp .env.example .env    # then edit: at least HOMEPILOT_TIMEZONE
npm run build
./bin/homepilot init
./bin/homepilot health
```

## Optional: the read-only host audit

```bash
bash scripts/audit-openclaw.sh
```

Useful if the Mac also runs OpenClaw. It prints tool versions, asks OpenClaw for its status, and
lists file names in `~/.openclaw`. It changes nothing, opens no config or credential file, and
writes one report to `data/openclaw-audit-<date>.md` (git-ignored). Read the report before
sharing it.

## Secrets

The simplest option, and the one in use on the Mac: put the values in `.env` and run
`chmod 600 .env`. A launchd service cannot answer a Keychain prompt, so the running service
reads only `.env`.

For interactive use, the Keychain also works (written, not yet verified; the command prompts for
the value):

```bash
security add-generic-password -U -s homepilot -a OPENROUTER_API_KEY -w
security add-generic-password -U -s homepilot -a HOMEPILOT_API_TOKEN -w
```

Remove one: `security delete-generic-password -s homepilot -a OPENROUTER_API_KEY`

## Model rankings and API keys

Routing works out of the box with the rankings file in the repository. To refresh it from
Artificial Analysis (free key from https://artificialanalysis.ai/data-api, put in `.env` as
`ARTIFICIAL_ANALYSIS_API_KEY` or in the Keychain):

```bash
./bin/homepilot rankings refresh   # LLMs and text-to-image; coding agents need a Pro key
./bin/homepilot models sync        # prices from OpenRouter, and flags unknown model ids
./bin/homepilot models list        # the checklist with scores and measured metrics
./bin/homepilot keys               # which keys are found, fingerprints, spend, caps
./bin/homepilot keys limit openrouter:default 20   # stop OpenRouter calls at $20 a month
```

The refresh rewrites `rankings/artificialanalysis.json`; commit it if you want the new data in
the repository. A running service picks up a new file on restart.

## Model gateway

Optional. Lets Claude Code and other apps use HomePilot as their model endpoint
([gateway.md](gateway.md)). Direct provider keys are optional; put them in `.env` or the Keychain.

```bash
./bin/homepilot gateway models --check --write   # once: confirm each provider's model names
./bin/homepilot gateway keys create claude-code --limit 40
./bin/homepilot gateway serve                    # or HOMEPILOT_GATEWAY_ENABLED=true with `run`
./bin/homepilot gateway status
```

## Running the scheduler

By hand: `./bin/homepilot run` (Ctrl+C stops it cleanly).

As a service that starts at login and restarts if it exits:

```bash
mkdir -p logs
sed -e "s|__NODE__|$(command -v node)|g" -e "s|__REPO__|$(pwd)|g" \
  scripts/launchd/com.homepilot.scheduler.plist.template \
  > ~/Library/LaunchAgents/com.homepilot.scheduler.plist
plutil -lint ~/Library/LaunchAgents/com.homepilot.scheduler.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.homepilot.scheduler.plist
launchctl print gui/$(id -u)/com.homepilot.scheduler | head -20
```

Stop and remove it:

```bash
launchctl bootout gui/$(id -u)/com.homepilot.scheduler
rm ~/Library/LaunchAgents/com.homepilot.scheduler.plist
```

Run only one scheduler at a time. Two would not send duplicates (jobs are claimed atomically),
but there is no reason to.

A LaunchAgent runs only while you are logged in. For a Mac mini that reboots unattended, enable
automatic login for that user, or convert this to a LaunchDaemon later. And a sleeping Mac sends
nothing: set the mini never to sleep (System Settings, Energy).

## iMessage setup

HomePilot reads texts and replies on its own through the open-source `imsg` tool
(`brew install steipete/tap/imsg`, macOS 14+). OpenClaw is not involved and is not changed.
Verified on the Mac mini on 2026-11-17: texts in, replies out, a reminder delivered on time, and
one OpenRouter-read message.

1. **Use a separate Apple ID on the Mac.** Messages on the Mac must be signed in to a different
   Apple ID from your phone's. If both are the same, your texts arrive as "sent by me" and
   HomePilot deliberately ignores them (that is also what stops it answering itself). Text the
   Mac at that Apple ID's address (often an email, not a phone number); a text sent anywhere else
   never reaches Messages on the Mac.
2. Install imsg: `brew install steipete/tap/imsg`, then `imsg --version`.
3. **Full Disk Access** (System Settings > Privacy & Security > Full Disk Access): add the app
   that starts HomePilot. Running by hand from Terminal, that is Terminal. For the launchd
   service it is the `node` binary itself: add the path printed by
   `realpath "$(which node)"` (with Homebrew that is a versioned path under `Cellar`, so grant it
   again after `brew upgrade node`). Reopen the app afterwards. imsg needs this to
   read `~/Library/Messages/chat.db`. If you run HomePilot from another app's terminal (such as
   VS Code), that app needs the access instead.
4. In `.env`:
   ```
   HOMEPILOT_ALLOWED_SENDERS=local-cli,+15555550100   # your phone number or Apple ID email
   HOMEPILOT_IMESSAGE_ENABLED=true
   HOMEPILOT_NOTIFY_HANDLE=+15555550100               # where reminders go
   ```
5. Check: `./bin/homepilot imessage status`. It should say the Messages database is readable
   and show your handle masked (for example `…0100`).
6. Listen-only test (still `HOMEPILOT_DRY_RUN=true`): run `./bin/homepilot run`, text the Mac
   "tasks" from your phone. The reply is printed in Terminal, not sent.
7. Go live: set `HOMEPILOT_DRY_RUN=false`, run `./bin/homepilot imessage send-test` (the first
   send makes macOS ask whether this app may control Messages: allow it), then
   `./bin/homepilot run` and text it again. If send-test times out after 15 seconds, the prompt
   was not answered: allow it under System Settings > Privacy & Security > Automation.

How it behaves:

- Only one-to-one chats from allowlisted handles are acted on. Anyone else gets no reply and
  their text is not stored. Group chats and edits are ignored.
- Each incoming text is handled at most once (its id is recorded before acting), and after a
  restart HomePilot continues from the last text it saw without replaying older history.
- At most `HOMEPILOT_IMESSAGE_MAX_PER_HOUR` texts per sender are acted on per hour.
- If imsg stops, `homepilot run` exits so launchd restarts it.
- Approvals by text (`approve CODE`) are accepted on this channel, because the sender is you,
  not an AI agent relaying for you.

## Dashboard

Tasks, reminders sent, model spend and budget, and a box to type commands, on
`http://127.0.0.1:8787`.

With the service: put a token in `.env` once (this prints nothing), then restart the service.

```bash
echo "HOMEPILOT_API_TOKEN=$(openssl rand -hex 32)" >> .env && chmod 600 .env
launchctl kickstart -k gui/$(id -u)/com.homepilot.scheduler
grep '^Dashboard' logs/scheduler.out.log | tail -1
```

`homepilot run` then serves the dashboard in the same process. Open it on the Mac with:

```bash
open "http://127.0.0.1:8787/?token=$(grep '^HOMEPILOT_API_TOKEN=' .env | cut -d= -f2)"
```

The first visit swaps the token for a cookie and removes it from the address bar; bookmark
`http://127.0.0.1:8787/` after that (the cookie lasts 12 hours). Without the service, run
`./bin/homepilot serve` instead; do not run both, as they use the same port.

Loopback only. To view it from another device, use an SSH tunnel
(`ssh -L 8787:127.0.0.1:8787 you@mac-mini`). Do not expose the port.

The fuller Next.js dashboard in `web/` reads the same API with the same token. How to build
and run it on the Mac is in [web/README.md](../web/README.md#run-it).

## Kill switch

```bash
./bin/homepilot pause     # stops all deliveries and tool executions now
./bin/homepilot resume
```

Held reminders are delivered once after resume.

## Backup and restore

```bash
./bin/homepilot backup                 # writes data/backups/homepilot-<timestamp>.db
./bin/homepilot backup /Volumes/Backup/homepilot
```

The copy is consistent even while the scheduler is running.

Restore:

```bash
launchctl bootout gui/$(id -u)/com.homepilot.scheduler   # or stop `homepilot run`
cp data/homepilot.db data/homepilot.db.before-restore
rm -f data/homepilot.db-wal data/homepilot.db-shm
cp data/backups/homepilot-<timestamp>.db data/homepilot.db
./bin/homepilot health
```

Backups contain your task titles and notification text. They contain no API keys.

## Upgrading

```bash
./bin/homepilot backup
git pull            # or unpack the new version over the old one
npm install && npm run check && npm run build
./bin/homepilot init     # applies any new migrations; safe to run repeatedly
```

Migrations only move forward. To go back, restore the backup taken before upgrading.

## Health and logs

- `./bin/homepilot health` exits non-zero when something needs attention: a job that failed
  permanently, a notification that could not be delivered, or jobs more than 10 minutes overdue
  (which usually means the scheduler is not running).
- `./bin/homepilot events` is the audit trail. `./bin/homepilot jobs` is the queue.
- The service logs to `logs/scheduler.out.log` and `logs/scheduler.err.log`. They are not
  rotated yet; a rotation rule is a later item.

## Going from dry-run to live

1. Keep `HOMEPILOT_DRY_RUN=true`. Add the OpenRouter key (with a credit limit set on it at
   openrouter.ai) and set `HOMEPILOT_MODEL_PROVIDER=openrouter`. Model calls become real.
2. Send a message the parser does not know and check `./bin/homepilot usage`.
3. Set up iMessage and run the listen-only test ([iMessage setup](#imessage-setup), step 6).
4. Set `HOMEPILOT_DRY_RUN=false` and run `imessage send-test`. Reminders and replies are now
   texted. Calendar, shopping and outside-message tools stay simulated whatever this says.
5. Install the launchd service (above) so it survives logouts and reboots.

## Uninstall, leaving OpenClaw untouched

```bash
launchctl bootout gui/$(id -u)/com.homepilot.scheduler 2>/dev/null
rm -f ~/Library/LaunchAgents/com.homepilot.scheduler.plist
security delete-generic-password -s homepilot -a OPENROUTER_API_KEY 2>/dev/null
security delete-generic-password -s homepilot -a HOMEPILOT_API_TOKEN 2>/dev/null
# if the skill was ever installed (it is not, by default):
#   rm -r ~/.openclaw/workspace/skills/homepilot
rm -rf ~/dev/homepilot
```

Then revoke the HomePilot key at https://openrouter.ai/keys. HomePilot writes nowhere else.
