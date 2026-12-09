# Module notes: stable base (M10.5)

Files: `src/dashboard/spend.ts` (new helpers), `src/server.ts` (step 3a), `src/dashboard/queries.ts` + `actions.ts` (overview field, `POST /spend/allow`), `ui/pages/overview.js` (`spendToday`), `src/memory/worker.ts` (`skippedProject`), `src/backup.ts` (new), `src/config.ts` (`spend`, `backup`, `memory.skip_projects`), `src/cli.ts` (serve's backup timer, worker deps), `scripts/serve.ps1`, `scripts/register-serve.ps1`. Tests: `test/spend.test.ts`, `test/spend-guard.test.ts`, `test/backup.test.ts`, one case each in `dashboard-actions`, `ui-lib`, `worker`, `config`, plus the XSS fixture. Spec: `docs/archive/specs/2026-11-15-m10.5-stable-base-design.md`; plan: `docs/archive/plans/2026-11-15-m10.5-stable-base.md`.

## 1. What it does

Every request (except `count_tokens`) is checked against today's spend of every row but dashboard actions: over `spend.warn_usd` one `spend.warn` event a day, over the day's limit (`spend.hard_usd` plus today's "allow more" amounts) a 403 `spend_cap` refusal. The Overview shows the line and the allow-more form.
Conversations of a project in `memory.skip_projects` are never reflected, by any path.
`serve` writes one online copy of `commons.db` a day into `backup.dir` and keeps the newest `backup.keep`; two PowerShell scripts run `serve` at logon through Task Scheduler.

## 2. What it exports, and who uses it

- `spentTodayAll(db, timeZone, now?, catalog?): number` (spend.ts): M11 Task 4's helper; used by `spendLimit` and by M11's cap. Since 2026-12-03 the guards (the server's `spend.hard_usd` check through `spendLimit(db, config, now, catalog)`, `routing.daily_cap_usd` in `smart-route.ts`, the vision switch's cap) pass the live catalog: a row its engine-run snapshot cannot price is priced at today's catalog price instead of counting 0. Why: on 2026-11-19..12-03, 97 `gpt-6-luna` requests had full usage and no price in their snapshot (the price was added later), so they were free against the cap. Reports (dashboard Overview, `api.ts` cap line) pass no catalog and keep unknown as unknown. A row no price covers (no usage, or a model priced nowhere) still counts 0.
- `SPEND_ALLOWED = "spend.allowed"`; `type SpendLimit = { day, spent, warn_usd: number | null, hard_usd: number | null, allowed_usd, limit_usd: number | null }`.
- `spendLimit(db, config, now?): SpendLimit`: server step 3a, `GET overview` (`spend_today`), `POST spend/allow`'s answer.
- `allowSpend(config, usd, event, now?): void`: `POST spend/allow` (`{ usd }`, 0 < usd ≤ 100).
- `ServerDeps.spendWarned?: string`: the local day `spend.warn` was written for (per process).
- `skippedProject(db, conversationId, skipProjects?): string | null` and `pickConversation(db, now, quiet, skip?, skipProjects?)` (worker.ts); `WorkerDeps.skipProjects?: string[]`, filled by `cli.ts workerDeps`.
- `backupDb(db, dir, keep, day): Promise<string | null>` (backup.ts): serve, at listen and hourly.
- Config types: `SpendConfig { warn_usd, hard_usd: number | null }`, `BackupConfig { dir: string | null, keep }`, `MemoryConfig.skip_projects?`; on `Config` they are optional so hand-built configs (tests) mean "no limit, no backup".
- `spendToday(t)` (overview.js): the Overview line and form.

## 3. Decisions not in the plan, and why

- **`false` turns a spend level off, not `null`**: this config's loader turns every YAML null into "use the default", so `null` could not mean off.
- **Allowances are summed by the day in their JSON (`$.day`), not by the event's time**: the day the user allowed it for is what counts, and it keeps the sum independent of the sink's clock.- **`spend.warn` is kind `refusal`** (owner `commons`) so the Inbox's "new codes" list shows it the first time without a new `EventKind`; it is not a refusal of the request.
- **`serve.ps1` restarts serve itself** (5 tries, 10 s apart since 2026-11-25, 60 s before; serve runs in its own hidden console (`Start-Process -WindowStyle Hidden -Wait`), because a Ctrl+C in a shared console killed the loop together with serve, which explains the 2026-11-24/25 deaths with no exit line; a crash after more than 10 minutes of running resets the count): Task Scheduler's restart-on-failure fires when the task fails to start, not reliably when the process exits non-zero. The task settings keep it as a second net. On start it stops whatever holds port 4000 and its `cmd` parent, then waits (2026-11-29; the parent holds `serve.log` open, and the first `Add-Content` would fail and end the new loop): `Stop-ScheduledTask` ends the loop but not serve, so before this the next start found the port taken, gave up, and left serve running with no watcher.
- **The 4 memories in the live store were deleted** at the user's request (backup first: `%USERPROFILE%\commons-backups\db\commons-2026-11-15-before-m10.5.db`); no smoke conversation had produced a memory, and every conversation was already reflected, so no clean-up command was built.

## 4. How to test

`npx vitest run test/spend.test.ts test/spend-guard.test.ts test/backup.test.ts test/worker.test.ts test/dashboard-actions.test.ts test/ui-lib.test.ts test/config.test.ts`: all pass. The scripts: `[System.Management.Automation.Language.Parser]::ParseFile` reports 0 errors for each; they were not run against the live setup. A serve on a spare port with a temporary config printed `backup <dir>\commons-<day>.db` at start.

## 5. Known limits

- The check reads the database on every request (one query over today's rows, priced like the Cost page); fine at hundreds of rows a day, worth a short cache at tens of thousands.
- Requests in flight are not counted until recorded: parallel requests can pass the limit together, by at most their own cost.
- A Commons own call (reflection, embeddings) is counted but never refused: only the request path is guarded.
- `spend.warn` once per day is in memory: a restart may write it again that day.
- Unknown prices count $0, so a model without a price is never limited.
- Pruning deletes old `commons-<day>.db` files only, not a `-wal`/`-shm` left beside one that was opened.
- The backup goes to the same disk; nothing off the machine.
- `.commons/serve.log` grows without rotation; delete it by hand now and then.
- Not verified on this machine: that `Stop-ScheduledTask` also ends the task's `cmd`/`node` children (check port 4000 is free after a stop).

## 6. What the next stage needs to know

- M11 Task 4 uses `spentTodayAll` as is; its cap (`routing.daily_cap_usd`) is separate from `spend.hard_usd`. The spend check (step 3a) runs before route resolution (moved 2026-12-09), so a request refused over `spend.hard_usd` makes no `smartRoute` classifier or Jev call and writes no conversation row. A bad model name over the limit now gets 403 `spend_cap`, not 400. Test: `smart-route.test.ts` "over spend.hard_usd ...".
- The user's `commons.yaml` needs `backup: { dir: ~/commons-backups/db }` and `memory.skip_projects: [model-trial]` added by hand; the task is registered by the user with `scripts\register-serve.ps1`.
