# Personal Codex CLI

## Installation and remaining activation — 2026-10-29

The verified build is installed as `Quota recovery and active fork package/`
inside `/Users/jin/.codex/bin/Codex auto resume 0.163.0/`. The shared
`codex-auto-resume` launcher now selects this package, including when called by
the existing `codex-school` fish function. The installed CLI hash matches the
release build below; all 39 helper/resource files match the previous package.
Both launcher profiles pass `--version`, and the update commands' `--help`
checks pass. The new package occupies about 347 MB.

The personal managed server was updated and pinned using
`app-server daemon update --from-cli --yes`, after Jin explicitly authorized
updating the personal profile first. Its selected binary matches the release
SHA-256, and its control socket reports running version 0.163.0. The installer
requested shutdown of the old process, reached its 60-second grace deadline,
and force-stopped it before starting the new process. Personal conversations
were not automatically resumed or sent new prompts.

Personal activation was verified after Jin restarted the server from a normal
Terminal (PID 14518). Its control socket responds, `config/read` succeeds,
automatic quota recovery is enabled, and the managed executable's SHA-256
matches the installed CLI and tested release build. No threads were loaded at
verification time, and no model request was sent.

The personal process initially launched from this execution environment failed
`config/read` with `Failed to synchronize managed preferences`. Explicit CF
home/login-name variables did not resolve it, and access to the normal macOS
launch context and Computer Use service was unavailable. Restarting from Jin's
Terminal resolved the configuration error without changing the binary or
disabling preferences checks:

```sh
env CODEX_AUTO_RESUME_HOME="$HOME/.codex" codex-auto-resume app-server daemon restart
```

The school daemon remains on its previous package and process (PID 5080 at the
time of verification), with its loaded tasks preserved. Jin chose to wait for
its active tasks to finish. Once the school main tasks and subagents are idle,
close their old CLI windows normally and run in fish:

```fish
source ~/.config/fish/functions/codex-school.fish
codex-school app-server daemon update --from-cli --yes
```

Then reopen the CLI and resume saved conversations. School automatic quota
recovery is currently disabled (`features list` reports false); enabling that
behavior also requires `codex-school features enable auto_resume_usage_limits`.
Personal automatic quota recovery remains enabled. No profile configuration
was changed during installation.

The previous package is retained. Rollback launchers, previous daemon package
selections/settings, installation logs, and sanitized before/after audits are
saved in `Installation 2026-10-29/` inside the installed bundle. No backend
activation job was scheduled; the school update remains a manual step.

## Build and focused validation — 2026-10-29

The quota recovery, paused-status/subagent-navigation, and active-task fork
patches compiled successfully with the pinned Rust 1.95.0 toolchain and the
space-conscious release profile below. The executable is `Build/release/codex`
and reports `codex-cli 0.163.0`. Its SHA-256 is
`895b1a73a704564c648245465f9501b6401a814b527c5df90e6fe8cd74ddad6e`.

Focused checks passed: five core quota unit tests, five mock-server quota
integration tests, and 92 distinct TUI tests. These cover premium-bucket
recovery, scheduled/manual/external retries with unchanged input, retrying only
the loaded waiting subtree, paused clocks and banner, picker badges and live
updates, Right Arrow navigation, ordinary `c` typing, and active forks before
the current prompt, including the source-completion race and preserved source
subscriptions. Both manually updated picker snapshots passed.

The initial TUI selection ran 99 tests: 90 passed, two new fixture tests failed,
and seven existing checks failed. The new fixtures were corrected to handle the
rollout helper's error type, persist assistant replay events alongside model
items, and flush the single-character paste buffer before asserting composer
text. Both corrected tests then passed. No production code changes were needed
during this validation.

Six remaining TUI failures stop at `Failed to synchronize managed preferences`
in the macOS loader: remote fork workspace roots, paginated fork hydration,
legacy-history fork/start negotiation, CLI fork defaults, and fork-last config
loading. The remaining status snapshot expects `v0.0.0`, while the build renders
`v0.163.0`. The relevant macOS loader, status test, and expected snapshot are
unchanged from the saved baseline. The mismatched snapshot was retained with the
validation logs rather than accepted.

CLI `--help` and `--version` passed. Direct-exec and code-mode CLI smoke tests
both stop at the same managed-preference synchronization step before contacting
the local mock model. The previous installed CLI reproduces that failure in
this execution environment. The full upstream suite and a live account reset
were not exercised.

Logs and the checksum are retained under `Build/Validation 2026-10-28` (the date
this run started). Tests used `just test --locked --cargo-profile release`,
`--retries 0`, and four test threads, with the same build environment as the CLI.
Core targets were `-p codex-core --lib -E 'test(usage_limit)'` and
`-p codex-core --test usage_limit_resume`. The TUI log records the broader
quota/status/picker/fork filter and the subsequent two-test fixture rerun.

At the end of build validation, the build had not been installed or activated;
subsequent installation status is recorded above. The build cache and existing
executables have been retained; V8 was not rebuilt, and the matching installed
0.163.0 code-mode helper is linked beside the release CLI for local checks.

## Fork the conversation before an active prompt

While a regular turn is running or waiting for quota, `/fork` and `/fork <name>` now create a fork ending immediately before that turn's opening user prompt. The command captures both the source thread and turn IDs when invoked, then sends the existing `beforeTurnId` boundary to the app server. The current prompt, partial answer, tool activity, and other items in that round are excluded even if the source finishes before the fork RPC is handled. A request captured for another thread is rejected rather than applied to the newly displayed conversation.

An active-task fork uses the current checkout and defers inherited goal continuation until the next user turn. The source task and its agent subscriptions stay attached and receive no interrupt, replacement prompt, or automatic retry. Idle `/fork` retains its existing checkout picker and latest-history behavior. Review-mode and not-yet-acknowledged prompt submission remain guarded.

Regression tests cover command dispatch while quota-paused, named forks, stable boundary capture after completion, exclusion of the current prompt/output, source and child subscription preservation, and source-thread mismatch rejection. This patch was initially saved without compilation or installation; subsequent build/test results are recorded above.

## Quota wait display and subagent navigation — 2026-10-27

The source now replaces the working animation with a static yellow `Paused — waiting for usage reset` status while a turn is quota-blocked. The working clock freezes, the row explains automatic recovery and the `c`/Right Arrow controls, and normal status returns on retry. Approval dialogs and quota waits have independent pause state, so closing one cannot restart the other. Quota waits are also excluded from the compaction clock, and the observed waiting state is restored when switching between loaded threads.

With an empty composer and no popup or transcript overlay, plain Right Arrow opens the same Subagents menu as `/subagents`. Drafts retain normal cursor movement. The menu keeps its existing stable order and marks each row with a visible badge: bold green `Running`, bold yellow `Waiting for reset`, or dimmed `Idle`/`Closed`. Search includes these labels. Live start, completion, quota, and close events refresh an open picker while retaining the selected thread.

Added regression tests and expected snapshots cover the paused banner, frozen and overlapping pause clocks, narrow status rows, Right Arrow versus draft editing, status badges, and live picker updates. Initial validation followed the earlier no-compilation instruction and was limited to Rust parser/format checks and Git whitespace checks. Subsequent build/test results are recorded above.

## Quota recovery source patch — 2026-10-23

The pre-patch custom source and existing fixtures are saved in Git commit `583aa3b` on `auto-resume-usage-limit-0.163`. This checkout was already a Git worktree; its local changes had previously been uncommitted. The baseline also preserves the existing pending `.snap.new` files without accepting those snapshots.

The new source permits a paced retry when a usage error names `premium`, the refreshed usage response has no `premium` bucket, and the ordinary `codex` bucket explicitly allows usage. If the backend advertises a separate premium bucket, that bucket remains authoritative. Missing permission, spend blocks, unrelated buckets, and failed usage reads do not trigger this fallback. The original reset timer and 30-second polling interval remain in place.

`turn/retryUsageLimit` now retries existing quota waits throughout the selected thread's loaded spawn subtree, including nested subagents. It validates the main turn ID before waking anything, leaves idle and unloaded agents alone, and creates no user messages. The `retried` response is true if any wait was notified. The request and response JSON shapes are unchanged.

With an empty composer, `c` in the main window also works when the supervisor is still running and only a known subagent is waiting for quota. The TUI retains that observed wait state independently of its bounded event buffer and clears it on retry or turn completion. Draft text, popups, and view-only restrictions retain priority. The existing warning strings are unchanged so older clients and shared servers still recognize the retry notice.

Regression coverage was added for the missing premium bucket, explicit exhausted premium buckets, unknown permissions, subtree retry with a grandchild and an unrelated waiting root, stale/completed main turns, preserved request input, and the main-window shortcut when only a child is blocked.

At Jin's request, this patch was initially saved without compilation, Cargo tests, packaging, or installation. Subsequent build/test results and per-profile installation status are recorded above. Running sessions need the updated frontend and backend for all changes to take effect. The school profile's separate disabled `auto_resume_usage_limits` setting has not been changed.

Base: official `rust-v0.163.0` (commit `8308618`), with local changes on
`auto-resume-usage-limit-0.163`. The earlier 0.159.2 checkout is unchanged.

Run `codex-auto-resume`, including `codex-auto-resume resume <thread-id>`.
The launcher uses `/Users/jin/.codex` and connects to its managed shared server,
which is pinned to this patched build with quota recovery enabled. The stock CLI
and school profile are not replaced. Close another app's attachment normally before resuming;
do not delete ownership locks or run two writers against the same thread.

Installed bundle: `/Users/jin/.codex/bin/Codex auto resume 0.163.0/`.
The fish `codex-school` function now calls `codex-auto-resume`, preserving its
school home, local proxy/CA settings, existing sandbox/approval flags, and
arguments. The launcher defaults to the personal home as before; an explicit
`CODEX_AUTO_RESUME_HOME` override selects the school home for this function.
Read-only daemon-version checks verified separate personal/school socket paths.
This is a frontend launcher change, not a school shared-backend upgrade or
restart. The previous function is saved as `codex-school-before-auto-resume.fish`
in the bundle, and the previous launcher as `codex-auto-resume-before-profile-override`.

Its CLI and matching official code-mode helper are kept together. The old
`codex-auto-resume-bin`, old helper symlink, stock CLI and existing processes
are left intact. The previous launcher is retained as `codex-auto-resume-0.159.2`.

## Shared server installation

The complete package is in `Shared server package/` inside the installed bundle,
with the patched CLI, official matching helper, bundled ripgrep and voice resources.
It was installed with `app-server daemon update --from-cli --yes`; the selected
managed copy lives at `/Users/jin/.codex/packages/app-server-daemon/current/bin/codex`.
Its SHA-256 matches the custom CLI, and the live server reports 0.163.0 with
`features.auto_resume_usage_limits=true`. Production updates are disabled in
the personal daemon settings so they cannot silently replace the patched build.
Existing personal remote-control identity and pairing were preserved and the
replacement reports connected. No school service was restarted or reconfigured.

The personal `config.toml` stores `features.auto_resume_usage_limits=true` and
`tui.terminal_resize_reflow_max_rows=0`. These are no longer injected as CLI flags:
upstream's daemon-eligibility filter rejects those overrides and would silently
fall back to embedded mode on a normal launch. The original config is saved as
`Personal config before shared routing.toml` in the installed bundle.
An interactive dashboard smoke test loaded ten inactive saved tasks. A separate
normal-launch test confirmed shared attachment without sending a model prompt;
its empty verification-only session was archived afterward.

Use `codex-auto-resume agents` for the shared dashboard. An already-open embedded
session cannot be moved into the server live: finish its turn, quit normally and
resume it with the updated launcher. Do not stop a live embedded turn merely to
move it. `--no-daemon` is no longer injected by the launcher.

Immediately before replacing the personal server, a read-only audit found zero
loaded sessions, queued inputs and saved goals, no recovery snapshot, and only an
idle helper child process. No active task was interrupted. The school server had
five loaded sessions and was left alone. The install required no compilation.

Rollback materials: the previous launcher is also saved as
`/Users/jin/.codex/bin/codex-auto-resume-0.163.0-no-daemon`; previous daemon settings
are in `Daemon settings before custom install.json` in the installed bundle.
The original standalone 0.159.2 package remains installed. Restoring only the
no-daemon launcher returns to embedded execution without stopping the shared server.
Restoring a prior server requires another idle-work audit and controlled restart;
do not replace a running executable or delete ownership locks.

## Quota recovery

`auto_resume_usage_limits` holds the original model request open after a
structured usage-limit error with `resets_at`. It retries after that time,
or earlier when a read-only usage check confirms capacity (checked every
30 seconds). User-applied banked resets in the TUI trigger an immediate retry.
Resets applied elsewhere and OpenAI-granted resets are detected by the usage
check. The CLI never automatically spends a banked reset or purchases credits.

While waiting, plain `c` with an empty composer retries the current request;
Esc cancels. Neither timed nor manual retries add a `continue` user message.
Unknown reset state or failed usage checks retain the original reset timer.
Repeated stale timestamps back off instead of spinning. This does not restore
a turn that already ended under an older executable, or persist a live wait
across quitting the process.

## Native terminal history

The personal config selects `tui.terminal_resize_reflow_max_rows=0`. Native scrollback
loads the full transcript, without Codex's replay row cap. Startup, thread
switches and clearing the visible view preserve terminal scrollback and replace
only Codex-owned visible rows. Unlimited native history is
source-backed for the visible region on resize and stream consolidation,
without replaying a full copy into scrollback. Existing off-screen prewrapped
lines retain their old layout; the terminal cannot portably erase or replace
only one application's scrollback rows. Fullscreen mode remains separate.
The terminal emulator still controls its own scrollback capacity.

### Display correction (2026-10-17)

The first display correction used `Display fix package/bin/codex` inside the installed
bundle. CLI SHA-256: `5fbaff06770107a2c298dd6c632e0f8204cfda75d5f10fde38f8aaf79a3e04a6`.
The old launcher is saved at `/Users/jin/.codex/bin/codex-auto-resume-before-display-fix`.
Its complete package and the running shared server were not replaced. These
changes are frontend-only; the existing custom shared backend still supplies
the same quota recovery and wait-tool behavior. No daemon restart is necessary.

Startup now claims the existing cursor row, not a blank page. If the startup
cursor probe times out, it claims one fresh bottom row instead of inventing an
origin and erasing the shell. View changes clear only Codex-owned visible rows.
The former full-screen newline preservation and `max_rows=0` resize bypass have
been removed. Keeping unlimited history no longer disables resize repair.

Compare native resize strategies at launch; these need no rebuild and no daemon
restart (use `env` so the examples also work in fish):

```sh
env CODEX_SCROLLBACK_REFLOW=visible codex-auto-resume
env CODEX_SCROLLBACK_REFLOW=append codex-auto-resume
env CODEX_SCROLLBACK_REFLOW=replay codex-auto-resume
```

`visible` is the default: repaint the visible transcript tail from source with
the new width; leave older terminal history alone. If a terminal moves rows into
scrollback during a resize, old wrapped fragments can remain above the repainted
tail. Portable ANSI cannot selectively remove those fragments without purging
unrelated history. This mode avoids deliberate full-transcript replay, but does
not promise globally deduplicated scrollback. `append` leaves previous
wrapping to the terminal emulator. Its live viewport follows cursor relocation
on shrink and stays next to existing output on expansion, rather than anchoring
to the new bottom and creating a blank page. `replay` emits the configured source tail
again (all of it when max_rows=0), so it can add duplicate history on resize.
None of these modes emits an erase-scrollback escape. Unknown values use `visible`.
Existing live TUIs keep the old code until exited and relaunched; do not interrupt
running work merely to upgrade its display.

Theme RGB colors are now converted at the output boundary to the terminal's
supported palette. Apple Terminal is capped at ANSI-256 unless an explicit
`FORCE_COLOR` override is supplied. This covers inline Markdown, fenced code,
diffs, and the live composer, not just one theme. It avoids unsupported RGB SGR
sequences being interpreted as dim/bold attributes. Intensity transitions also
restore bold when removing dim, and a line-clear resets the cached foreground
so later text cannot inherit the wrong color.

Display verification: all 210 selected terminal, history insertion, resize,
startup editing, Markdown, palette and mode-parser tests passed. The RGB cursor
fixture now explicitly supplies a true-color test palette instead of assuming
that headless stdout supports RGB. The full upstream suite was not run; a broader
exploration also found an unrelated owned-startup snapshot's version-dependent
padding (from the earlier package version bump), which was left unchanged.

Two isolated tmux runs used a local mock Responses endpoint, temporary Codex
homes and dummy credentials, not a live account. The checks verified one blank
row between shell output and startup, preserved shell history and an unsent draft
through 56x24 / 120x40 / 80x30 / 120x40 resizes, and no raw RGB escape sequences
when identifying as Apple Terminal. A separate baseline check showed one normal
response before resizing; older fragments were retained across the native
scrollback boundary as documented above. The ignored Rust tmux fixture is also
provided for future runs; the end-to-end checks here used a standalone Node/tmux
harness to avoid compiling another large test executable.

Build-directory measurements stayed around 4.8–4.9 GB. Generated build artifacts
were cleaned after verification; installed packages and rollback materials remain.

### Append resize regression follow-up (2026-10-17)

The initial display-fix build incorrectly used source-replay viewport geometry
in `append` mode even though that mode skips source replay. A local mock/tmux
check reproduced a 73-row blank gap after expanding from 80x24 to 364x95.
The replacement gives append-only mode its own cursor-aware viewport update:
clear from the relocated live UI, retain previous transcript wrapping, and do
not move to the new bottom just because the window grows. Without a cursor
report, a bottom-aligned shrink uses a bounded geometry fallback. The stricter
terminal check also exposed old live UI leaking into scrollback in `visible`
mode, which had left its live viewport on the old geometry path while waiting
for debounced source reflow. Both native `visible` and `append` now use the
cursor-aware live geometry; `visible` still repaints only its bounded source
tail after debounce. Explicit full `replay` and alternate-screen layouts keep
their existing geometry path.

The same investigation isolated a second cause: tmux saves a whole visible
screen into scrollback when ED0 clears from the origin. Cursor-aware positioning
alone did not prevent the extra copies in `visible` mode. Native clearing now
uses bounded per-row EL (`CSI 2K`) instead of ED0, including when Codex owns row
zero. A terminal-only probe reproduced ED0 saving the old screen and confirmed
per-row EL does not. Earlier candidate packages are retained as diagnostics;
they are not the final installed renderer.

`codex-rs/tui/tests/resize_smoke.mjs` is a standalone Node/tmux regression check
using a local HTTP mock and a dummy Codex home. It retains captures and test
state. Run it with an absolute candidate CLI path and `append` or `visible`.
It checks draft/footer uniqueness, preserved shell and transcript history,
the large-window blank gap, and that resizes do not call the model again.

All three new append viewport regression tests passed, including expansion to
364x95, relocated composer/footer clearing, and an unchanged successful cursor
report while shrinking. The broader focused renderer selection passed all 219
tests (zero failures) before the final native-mode routing and row-erase changes.
The final row-erase/parser module's three tests passed independently against
the same built Crossterm dependency, avoiding another large TUI test-executable
rebuild. The full upstream suite was not run.

Final installed frontend: `Native row erase package/bin/codex` inside the bundle.
SHA-256: `2bae1cd590af7c6162a74bbaf7d31f4f90633127e92585756e570e3a28a7349a`.
Launcher rollback: `/Users/jin/.codex/bin/codex-auto-resume-before-native-row-erase`.
The launcher still uses the personal home and existing shared server, with no
extra CLI flags or server restart. CLI and managed server both report 0.163.0.

The final executable passed all four isolated mock/tmux runs: `append` and
`visible`, each with short and wrapping drafts, across eight sizes from 56x16
through 364x95. Every check retained exactly one live footer across the visible
screen and scrollback, preserved shell and transcript history, and made no
additional model requests while resizing. The old 73-row expansion gap became
two rows in the short-draft append case. Retained evidence directories in the
system temp folder end in `d4Lkzm` (append), `fFlDdP` (append/wrapping), `J0z89j`
(visible), and `f06VAq` (visible/wrapping), all prefixed `codex-append-resize-`.
These are terminal-emulator checks, not a direct Terminal.app UI run.

No further cleanup was performed. The roughly 4.8 GB generated build cache,
temporary test state, installed candidates, and rollback copies are retained.
Already-written debris in an older terminal's scrollback is not purged; test
the new renderer in a fresh tab after normally quitting/resuming the frontend.

## Waiting without token-wasting polls

- Initial `exec_command` waits now accept up to `yield_time_ms: 1800000`
  (30 minutes), retaining the 10000 ms default and existing platform minimums.
  Commands that finish earlier still return immediately. This is an observation
  window, not a process-killing timeout; one-shot execution deadlines are unchanged.
  Nonempty `write_stdin` calls retain their separate 30000 ms cap.
  Use a matching or longer positive outer `functions.exec` pragma and, if needed,
  `functions.wait` duration. Both wrappers already accept long positive waits;
  no code-mode helper rebuild or protocol change is needed for this approach.
- `wait_agent({"timeout_ms": -1})`: wait indefinitely for agent activity
  (v2), or a target's final status (v1).
- `write_stdin({"session_id": ..., "chars": "", "yield_time_ms": -1})`:
  wait until the existing process exits. Output collection remains bounded.
  Use finite waits for interactive prompts or intermediate progress checks.
- Cancellation remains available. Positive terminal poll windows now default
  to a maximum of one hour; configured limits still apply. Existing default
  finite timeouts and the meaning of zero are unchanged. Values below -1 are
  rejected, as is -1 with nonempty stdin.

Tool descriptions are generated into the executable. Bundled multi-agent
developer guidance now recommends indefinite waits for completion-only work.
Other model instructions can also come from a remotely refreshed model catalog
or local configuration; they are not all hard-coded in one prompt.

When a terminal wait is wrapped in `functions.exec`, give the enclosing cell a
long positive `yield_time_ms` (for example 3600000), and use a similarly long
`functions.wait` if needed. The outer cell already supports long positive waits;
`-1` is the nested terminal tool's sentinel, not the code-mode cell's timeout.

Suggested AGENTS.md addition:

> When only waiting for agent work, use wait_agent with timeout_ms=-1. For a
> long unattended terminal job, use empty write_stdin with yield_time_ms=-1.
> Use finite waits when a real deadline, interactive prompt, or progress check
> requires attention; avoid repeated short polls that return no progress.

### Thirty-minute initial exec waits (2026-10-18)

The launcher now selects `Long exec wait package/bin/codex` inside the installed
bundle. CLI SHA-256:
`fade9638d1fccba89910baf95b14d8737370ba90d33b3630cff29f78c671fcd8`.
The previous launcher is retained at
`/Users/jin/.codex/bin/codex-auto-resume-before-long-exec-wait`, pointing to the
unchanged `Native row erase package`. All other packages and the Build cache
are retained. The new package is about 359 MB; the shared release Build cache
was about 6.7 GB after verification. No cleanup was performed.

This extends only the initial interactive `exec_command` observation ceiling
from 30000 to 1800000 ms. The 10000 ms default, zero/platform minimum handling,
bounded output, one-shot command-killing deadlines, nonempty stdin cap, and
existing indefinite agent/empty-stdin waits are unchanged. Tool descriptions
recommend long finite waits for unattended commands and matching positive
code-mode wrapper waits. No signed sentinel or helper protocol change was made;
the official helper is byte-identical to the previous package's helper.

Verification: 23 distinct focused core unit tests passed, covering argument
defaults, bounds, tool definitions, and process-manager/output collection
behavior. Three standalone checks against the freshly compiled protocol library
verified long positive wrapper waits, the unchanged default, and rejection of
negative wrapper waits. A separate Cargo protocol-test build was stopped when
it began compiling another dependency variant; its artifacts were retained.
The complete upstream test suite was not run.

Three local-only packaged CLI smoke tests passed: immediate completion with
a 30-minute requested wait, a 31-second direct command, and a 31-second command
inside code mode with a long outer pragma. Each used exactly two mock model
requests, with no polling round trip. They also verified the new ceiling in
the exposed tool definitions. The previous CLI reproduced the early-yield
failure with the 31-second command. No live account or shared daemon was used.
The reusable smoke test is `codex-rs/core/tests/long_exec_wait_smoke.mjs`;
its isolated test homes and evidence were retained.

Shared servers were not restarted or replaced. To activate the backend change,
run the following in fish only when the corresponding profile's tasks are idle,
then reconnect/resume sessions to obtain the refreshed tool contract:

```fish
source ~/.config/fish/functions/codex-school.fish
codex-school app-server daemon update --from-cli --yes
```

For the personal profile, independently:

```fish
codex-auto-resume app-server daemon update --from-cli --yes
```

## Space-conscious build

From `codex-rs`, use the Rust toolchain pinned in `rust-toolchain.toml`:

```sh
PATH=/Users/jin/.cargo/bin:$PATH \
CARGO_TARGET_DIR='../Build' CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=4 \
CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_LTO=false \
CARGO_PROFILE_RELEASE_OPT_LEVEL=1 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=32 \
CARGO_PROFILE_RELEASE_STRIP=symbols MACOSX_DEPLOYMENT_TARGET=12.0 \
cargo build --release -p codex-cli --bin codex
```

Use the same environment and `just test --cargo-profile release ...` for
focused tests; do not create a separate debug target tree. Monitor `du -sh
../Build` and stop before 10 GB. Retain installed binaries, source, and the
generated `Build` cache; Jin requested no further cleanup on 2026-10-17.
The matching official code-mode helper can be downloaded from the 0.163.0
GitHub release instead of compiling V8.

## Verification

On 2026-10-17, 40 focused core/TUI/prompt tests passed, including finite and
indefinite waits, unchanged zero/minimum timeout behavior, bounded output,
quota checks, manual retry, reset application, history hydration and terminal
scrollback preservation. Three mock-server integration tests also passed for
scheduled, manual and external-reset recovery; they assert identical request
input across retries, without an extra user message.

Stable and experimental schema generation passed, as did JSON and TypeScript
fixture comparisons. The matching official helper's release checksum was
verified, and it executed JavaScript on this Mac. The complete upstream test
suite was not run. No live account reset was redeemed for these checks.

Installation checks: `codex-auto-resume --version` reports 0.163.0; the backup
launcher and stock `codex` still report 0.159.2. The installed feature flag was
checked using a temporary Codex home, without opening personal task data. The
new bundle is about 322 MB. Build-directory measurements topped out around
6.8 GB; `cargo clean` reclaimed 6.4 GiB after installation. The generated build
directory and temporary download were removed. Source, tests, schemas and
previous executables remain.
