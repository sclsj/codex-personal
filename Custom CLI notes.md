# Personal Codex CLI

## Plus and Business in the same managed ChatGPT login

Enable these settings in the shared app server's Codex home when deploying the build.
Merge them into the existing features table if it already exists.

```toml
[features]
seamless_workspace_switch = true
auto_resume_usage_limits = true
```

Switch with the desktop workspace picker. Running commands stay alive. A model
request interrupted by the switch can retry on the selected workspace, sending
the current chat context there. A quota wait with a reset time retries the same
turn after a successful switch, without a new chat message. Manual Stop stays
stopped. If the target fails validation, Codex attempts to restore the original
workspace and leaves quota waits paused. A switch requiring browser sign-in
is refused while chats are loaded.

With both seamless switching and the normal Fast capability enabled, eligible
models use Fast on Business (including legacy Team) and standard speed on Plus
during December 2026 in Shanghai. This applies to requests from existing chats
and to retries. It leaves explicit Flex and other specialized tiers alone.
The desktop picker still shows the saved setting.

To disable the automatic speed rule immediately for future requests, create
`disable-business-fast` in the shared server's Codex home. With the default home,
run `touch ~/.codex/disable-business-fast`. Remove that file to re-enable the rule.
The override expires at 00:00 on January 1, 2027 in Shanghai. Disabling it or
reaching that time restores your configured speed. The override never saves Fast.

## Optional per-chat accounts and workspaces

Per-chat accounts are off by default. The standard workspace switch changes
the shared login. Once profiles are enabled, that switch is locked to protect
the owner and the saved assignments. Use the Personal desktop profile picker,
the running daemon's CLI, or the RPC below. School has a separate home.

Each chat can use Personal, its paired Business workspace, or a named Business
profile signed in with another account. Two different users in the same
organization can have separate profiles. Each profile has independent
credentials. Chats sharing a profile coordinate refresh. Codex never chooses
another account automatically when quota runs out.

**Data boundary.** Moving a chat allows the selected account and organization
to receive its existing conversation and tool results. Local history, files and
running commands are shared. Only move content you are allowed to share.
Anyone with access to this daemon can select a configured profile.

### Try it locally without replacing the desktop daemon

The desktop Add account flow does not create these profiles. Download the
Apple silicon package from the matching GitHub release and unpack it in a
separate directory. Run the helper from this checkout on the Mac, pointing
it at the unpacked executable. Do not run the managed installer for this test.

```sh
python3 scripts/personal-chat-trial.py /path/to/unpacked/bin/codex studio office
```

Omit the names to try only Personal and Business. Add up to four names for the
six-profile scenario covered in CI. The helper opens a browser for each
missing login. Choose Personal twice, first for the trial server owner and
then for the independent Plus profile. Next choose the matching Business
workspace, then each named Business account. If the browser reuses the wrong
account, open the sign-in link from the terminal in the correct browser profile.

The helper saves sign-ins in a private `~/.codex-chat-trial` directory, separate
from both desktop homes. It launches a temporary app server over standard
input and output, verifies each profile with an empty ephemeral chat, then
reports the lowest-usage eligible selection. It sends no chat prompt. Login,
membership, usage and any necessary token refreshes contact the real service.
The trial server exits afterward. A repeat run reuses the saved trial logins
and regenerates only the trial's profile settings. Keep these files private.

To correct a login, close the trial first, then run the following against
that one trial directory. Use `~/.codex-chat-trial` itself for the trial owner.

```sh
CODEX_HOME="$HOME/.codex-chat-trial/chat-workspaces/studio" /path/to/unpacked/bin/codex -c 'cli_auth_credentials_store="file"' login
```

### Use the current account plus one or more Business tokens

Use the patched executable as `codex`. With `--current-owner`, the daemon's
existing file login becomes the first profile. This can be a browser login or
a ChatGPT personal access token. Its verified plan determines whether its name
is `personal` (Plus) or `business` (Business or Team). The daemon remains the
only process responsible for its OAuth refresh. The other profiles can use
browser logins or tokens, including different users in the same organization.
This setup needs no paired Personal and Business sign-ins.

To add a new profile named `studio`, run the following in a private terminal.
The hidden prompt takes a ChatGPT personal access token. Keep secrets out of
chat, shell history, command arguments and settings. Use a new directory for
each account. The command stops if the profile directory already exists.

```sh
(
  set -e
  umask 077
  home="${CODEX_HOME:-$HOME/.codex}"
  folder="$home/chat-workspaces/studio"
  mkdir -p "$home/chat-workspaces"
  mkdir "$folder"
  python3 -c 'import getpass, warnings; warnings.simplefilter("error", getpass.GetPassWarning); print(getpass.getpass("ChatGPT access token: "))' |
    CODEX_HOME="$folder" codex -c 'cli_auth_credentials_store="file"' login --with-access-token
  codex app-server workspaces --current-owner --auto-select --setup studio
)
```

The last command previews a disabled configuration. For another account,
change the directory name and include **all** additional aliases in the
preview, e.g. `--setup studio office`. Check the returned `owner_profile`,
user and workspace IDs, default, and automatic selection list. Save the
reviewed JSON as `chat-workspaces.json` in the main Codex home and set
`enabled` to `true` when ready. Preserve any custom allowlist and existing
profile names. Changing the current login to a different workspace can
invalidate the owner profile. Restore the original login before resuming
its chats.

For a Business owner with an independent same-user Plus login already in
`chat-workspaces/personal`, use `codex app-server workspaces --current-owner
--auto-select --setup personal studio` (replace `studio` with your existing
additional Business names). The leading `personal` adds a manual fallback.
Business remains the owner and default, and Plus stays out of Auto. On an
enabled installation preserve the existing settings and add only the verified
`personal` account ID. Select `personal` in the chat picker to resume a quota
wait, or `business` to switch back. The selection persists across restarts.

For concurrent Plus and Business on one user, you can keep a verified Plus
login as the current owner and give its Business workspace a separate
ChatGPT access token. Use a name like `main-business` for that token and
include it alongside all other named profiles in the setup preview. Check that
the preview identifies `personal` as the owner profile and the intended
Business workspace on the same user. A workspace switch can leave the ID
token on the previous workspace until OAuth refresh. Do not enable profiles
if setup rejects the credentials. Never edit the claims or copy a refresh
token to resolve a mismatch. The paired setup below also works when both
workspaces have independent logins.

A token is bound to one user and workspace. Setup and selection verify it
online with OpenAI's `whoami` endpoint. The app server also checks membership,
plan and routing before using the profile. Tokens have no OAuth refresh grant.
To replace a revoked token, repeat the hidden login pipeline for its existing
directory, then reselect the profile with `codex app-server workspace CHAT_UUID studio`.
A model request paused on a token rejection can resume on a verified replacement
or another explicitly selected account. Reselecting the unchanged token does
not trigger a retry. Never copy or link a rotating OAuth grant.

### Paired Personal and Business setup

Use the patched executable as `codex`. Keep the existing daemon owner login in
the main Codex home. Existing two-workspace settings and saved chats still
work. To add accounts, sign in only for the new profiles and include all
additional names in the preview below.

Choose a stable name for each extra Business login. Names start with a lowercase
ASCII letter and contain up to 64 lowercase letters, digits, hyphens or
underscores. The names `personal`, `business` and `threads` are reserved.
For example, to set up a fresh installation with two additional accounts,
run the following commands, completing each browser sign-in separately.

```sh
home="${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$home/chat-workspaces"
chmod 700 "$home/chat-workspaces"
for name in personal business studio office; do
  folder="$home/chat-workspaces/$name"
  mkdir -p "$folder" && chmod 700 "$folder" || break
  CODEX_HOME="$folder" codex -c 'cli_auth_credentials_store="file"' login || break
done
codex app-server workspaces --setup studio office
```

For `personal`, choose Plus. For `business`, choose the paired Business
workspace on the same user as Personal and the main daemon. For each remaining
name, sign in to the intended account and choose its Business workspace.
Never copy or link a credential file or run a second server against these
directories. Each browser sign-in needs a separate refresh grant.

The preview checks OAuth identity and plan claims locally and verifies any
access tokens online. It prints a disabled configuration without secrets. It leaves the
running server and settings untouched. With four extra accounts use, for example,
`codex app-server workspaces --setup studio office east west`. With only the
original pair use `codex app-server workspaces --setup`.

Review the IDs, choose the default for unassigned chats and set `enabled` to
`true` in `$home/chat-workspaces.json` when ready. Here is an example with two
additional logins. The second one shares the primary Business workspace ID.

```json
{
  "enabled": true,
  "default": "personal",
  "personal": "PERSONAL_ACCOUNT_ID",
  "business": "BUSINESS_ACCOUNT_ID",
  "owner": "DAEMON_USER_ID",
  "additional_business": [
    { "name": "studio", "account": "STUDIO_ACCOUNT_ID", "user": "STUDIO_USER_ID" },
    { "name": "office", "account": "BUSINESS_ACCOUNT_ID", "user": "OFFICE_USER_ID" }
  ]
}
```

The owner ID is required with additional profiles. Each profile binds one
unique combination of user ID and account ID. Keep the names and identities
stable. Before deleting a profile, move its saved chats to another valid
profile. A missing or reassigned name blocks resume instead of sending the
conversation to a different account. To recover, restore the previous mapping
and login. Changes to the list are picked up when loading or moving chats.

Enable `auto_resume_usage_limits` to wait at quota limits. The December speed
rule also requires `seamless_workspace_switch` and the normal Fast capability.
The new selection applies when a chat loads. Existing loaded chats keep the
mode they started with. Older chats without an assignment use the default.
New chats use the default unless you select a profile or enable the usage
comparison below. The selection is saved per chat under
`$home/chat-workspaces/threads/`. Child agents share the root selection.
An ordinary fork inherits the saved workspace and can be moved independently.

### Automatically select the least-used account for new chats

Opt in by adding an ordered list to `chat-workspaces.json`, for example
`"auto_select": ["personal", "business", "studio", "office"]`. To preview a
complete disabled configuration including every listed profile, use
`codex app-server workspaces --auto-select --setup studio office`. Review the
list before enabling it. Include only organizations permitted to receive
your new chats and their project context.

A fresh root chat compares live included Codex usage in parallel. The lower
of the profiles' highest used percentages wins, so 20% over five hours and 25% weekly
beats 1% over five hours and 90% weekly. Ties use the other reported window, then
list order. Missing or mismatched user, workspace or plan evidence, a denied
or exhausted allowance, no usable windows, and failed usage reads make a
profile ineligible. If nothing qualifies, the request fails without selecting
an account. An explicit profile still works independently of this comparison.
The comparison does not redeem reset credits or request Reserve.

Existing chats, forks, child agents and manually selected profiles skip the
comparison. A quota pause never transfers an existing conversation to another
account automatically. Remove `auto_select` or use `[]` to disable the rule for
future chats without restarting the daemon.

### Prepare a new Auto chat while composing

The Personal daemon can warm checks for the configured Auto list before Send.
Merge `"verification_cache_seconds": 120` and `"usage_cache_seconds": 12`
into `chat-workspaces/Native settings.json` under the Personal Codex home.
Preserve other keys, including any `auto_failover` and `remote_control_plus`
settings. The file is private to the current user (mode 0600). Use the updated
CLI first. Earlier builds reject unfamiliar settings.

Run `codex app-server workspaces --prepare` against a running local daemon
to exercise the same checks as the desktop. The RPC
`account/chatProfiles/prepare` takes an empty object. It returns a boolean
`prepared` and never creates a conversation, saves an assignment, or sends a
prompt. The desktop triggers it for a visible Auto draft and rate-limits
further requests during editing. No polling is needed for an idle draft.

The daemon checks the current profile list and credentials again at Send.
Verified quota scores and denials can be reused for the configured interval,
capped at 15 seconds, the verification lifetime and the earliest quota reset.
They are scoped to a verified login and backend. A quota change during that
interval can affect which account gets the next chat. Failover always checks
current and destination quota live. Disable speculative preparation and quota
reuse by omitting `usage_cache_seconds` or setting it to zero. A zero
verification lifetime also disables both. Account selection and explicit
profile checks still run if the preparation command is unavailable.

### Inspect or move one loaded chat

```sh
codex app-server workspaces
codex app-server workspace CHAT_UUID
codex app-server workspace CHAT_UUID studio
codex app-server workspace CHAT_UUID business
codex app-server workspace CHAT_UUID personal
```

The plural command lists configured names without verifying availability.
For inspection or a move, use the UUID of a loaded root chat. The singular
command connects to the current home's control socket and never starts or restarts the daemon. The original
quota-paused turn retries on a successful move without a new user message.
A running request can finish on the original workspace. Future model requests
use the new one. A rejected move keeps the prior assignment. A stopped turn
stays stopped.

Clients can use `thread/start` with `config: { "chat_workspace": "business" }`.
Use `thread/workspace` with `{"threadId":"CHAT_UUID"}` to read the selection,
or add `"workspace":"studio"` to change it. Both methods accept any configured name.
The response contains `workspace` and `changed`. The API never returns tokens.

If a grant is rejected, repeat the login for that dedicated home, then reselect
it for the affected chat. You can also move the paused chat to another valid
profile. Both tokens must contain the selected profile's ChatGPT user and
workspace IDs. The daemon must still be signed in as the configured owner. The plan
must be Plus for Personal or Business/Team for Business, including after
refresh. Account discovery must confirm the plan and session access. Missing
or conflicting evidence blocks the selection. A failed check prevents
persistence of a mismatched refresh response. These checks supplement the
server's authorization and do not authenticate JWT signatures themselves.

To stop assigning new chats, set `enabled` to `false`. Previously assigned
chats refuse to reload through the global login while disabled. Re-enable the
feature to recover them. No saved credentials or history are deleted.

## Code Mode output budgets

Set a shared budget near the top of `config.toml`, before any section headers.

```toml
tool_output_token_limit = 24000
```

Each `functions.exec` result and each `functions.wait` result inherits this limit
independently. All the text emitted together shares one budget. A call can override
its own budget with `// @exec: {"max_output_tokens": 12000}` on the first line or
with `max_tokens` on a wait. Nested commands keep their own explicit limits.
The history policy can still trim output from a call that requests more.

To use a separate default for Code Mode, set `default_max_output_tokens` in
`[features.code_mode]`. If you already have `code_mode = true` under `[features]`,
replace that entry with the table and include `enabled = true` in it.
With both limits unset, each exec and wait defaults to 10,000 tokens, and history
uses the model's policy. Restart the CLI and any shared daemon after editing.

## Reporting a different OpenAI client version

For one interactive launch with Astra 6.3, run the patched executable with

```sh
codex --report-version 0.177.4 -m gpt-6.3-astra -c 'model_reasoning_effort="max"'
```

For daily use with the shared daemon, put the following line at the top level of
the relevant profile's `config.toml`, before any section headers. Use the patched
binary for both the CLI and the daemon. Restart the daemon after changing the
setting so it reloads its model catalog.

```toml
openai_client_version = "0.177.4"
```

The flag overrides the file for one invocation. Interactive launches with the
flag use an embedded server, so other clients keep their existing settings.
The built-in OpenAI provider sends this version in its `version` header and
`/models?client_version=…` query. The model cache is checked against the same version.
Use the built-in provider without a static `model_catalog_json` override for live
discovery. The older `codex-astra` launcher selects its own provider and static catalog.

Removing the setting restores the build version on the next startup. The
User-Agent, `--version`, updates, account access and supported features still
depend on the actual installation and account.

## Installation of 0.170.0 — 2026-11-18

Jin authorized installation after the source and runtime checks below. The official `rust-v0.170.0` arm64 macOS package archive was downloaded and verified against the GitHub release asset SHA-256 `975524bf13aedd1b122d8d0e00c09ee67091b8f688c0b374943dbb3cf22c7893`. Its main executable was replaced with the tested custom build, SHA-256 `8a8d2fa7526a215c5381a7a1d8acc430728706af113dd04287d9f391cd480329`; its matching code-mode host, exec server, ripgrep, and voice resources were retained. The assembled 42-file package and checksums are in `Build/Installation 2026-11-18/`. The matching 0.170.0 code-mode helper passed the local-only 31-second command smoke check in 31.3 seconds with exactly two mock model requests.

The personal profile was idle with no loaded threads or background commands immediately before running the supported `app-server daemon update --from-cli --yes`. Its selected package is now `/Users/jin/.codex/packages/app-server-daemon/releases/local-7b342d2f73d8294349ff0bbea4a3accd65a666523d1fb74e5adf0c7dc177d42f-aarch64-apple-darwin`. The running server reports 0.170.0, PID 34010 at verification; all 42 installed files match, `config/read` succeeds, and `model/list` includes `gpt-6.2-sol` and `gpt-6.2-astra`. The existing `codex` and `codex-auto-resume` launchers already resolve the managed `current` package and required no edits. The package remains pinned. No model prompt was sent.

School activation is queued because this installation conversation is still active on its old server. The detached one-shot `Build/Installation 2026-11-18/Activate when idle.py` waits for all loaded school threads to be idle and all background terminals to finish, requires a five-second quiet interval, and rechecks immediately before the supported update. It cancels if the old daemon identity or selected package changes and times out after 30 minutes. After activation it verifies every package file, server version, configuration access, and both GPT-6.2 model entries. It never resumes conversations or sends prompts. `School activation status.json` and `School activation.log` in the same directory record the authoritative eventual result; this note does not claim the deferred activation has completed. The existing `codex-school` function follows the school's managed `current` package automatically. Already-running Terminal frontends keep the old executable until exited and relaunched.

Previous complete packages remain available for rollback: personal `/Users/jin/.codex/packages/app-server-daemon/releases/local-63382c4df607a2037f6fc9efdebdc238b99a572f660330e28ff829d8a44a49c1-aarch64-apple-darwin` and school `/Users/jin/.codex-school/packages/app-server-daemon/releases/local-92a9a6cc32808c195885379ac778c55d4eb0dfd6482bc3ebdc81b58a23f56994-aarch64-apple-darwin`. Both old executables have SHA-256 `6a7ab1f817fd92ad8d0a08019a6e6eee3e9dbebea2cefa2c6b67e84ddea93d19`. To roll back an idle profile, run its old package's `bin/codex app-server daemon update --from-cli --yes` with `CODEX_HOME` and `CODEX_AUTO_RESUME_HOME` explicitly set to that profile. Previous launcher files, settings, PID identities, and selection metadata are preserved in `Build/Installation 2026-11-18/Before installation/`. No existing package or build cache was manually removed.

## Upstream 0.170.0 and native history repair — 2026-11-18

The source is updated to the latest stable release checked on November 18, `rust-v0.170.0` (`29eb79e9866b3262a777fdf8195c1b9e63684c91`), on branch `auto-resume-usage-limit-0.170`. Merge commit `0407a697f6` retains the custom quota recovery, long waits, active forks, native history, palette, personal-use configuration, and single-job build settings. The former working tree was saved as `7b93f26`, also reachable through `backup-before-0.170-2026-11-18`. The upstream catalog includes `gpt-6.2-sol` and `gpt-6.2-astra`, both with minimum client version 0.166.0. All 174 workspace package versions are 0.170.0; external dependency versions match upstream. Quota polling now uses upstream's runtime authentication when enabled, and the personal-use cloud configuration stubs match the new loader interfaces.

Read-only AppleScript captures and JSONL comparisons confirmed a truncated paragraph followed by its complete copy, and separately repeated old answer/tool tails after prompt reversion. Each matching authoritative JSONL response occurs once. Both affected frontends were running the November 8 executable with SHA-256 `6a7ab1f817fd92ad8d0a08019a6e6eee3e9dbebea2cefa2c6b67e84ddea93d19`; this was not an old-binary installation mismatch. Focused excerpts, source records, and runtime identities are retained under `Build/Investigation 2026-11-18/`. Raw Terminal captures remain local and are not committed.

The table/prose reproduction showed that completion flushed rows into the old history area, then repainted a larger canonical suffix after the live preview disappeared. That copied already archived rows back into the screen. Visible repair now respects the actual visible history footprint, and drains settled pending output before superseding the emission journal. Authoritative final text supplies any missing rows before repair, including completions longer than a screen. A zero- or one-row history region uses full-screen insertion with per-row clearing, avoiding both invalid scroll regions and ED0's terminal-dependent archival of disposable previews. Native prompt reversion and inline overlay restoration preserve emitted history instead of replaying old answers; the revert marker and editable prompt are retained. Explicit replay and owned-screen modes retain their separate behavior. Older native rows remain immutable, so arbitrary source rewrites or terminal resize behavior are not a promise of globally deduplicated historical scrollback.

Self-contained mock/tmux regressions are `codex-rs/tui/tests/native_table_stream_review.mjs`, `native_completion_review.mjs`, and `native_prompt_revert.mjs`. Against the November 8 baseline, the table case duplicates the paragraph, prompt reversion repeats the earlier answer, and a long authoritative completion loses early paragraphs. The baseline executable is preserved as `Build/Investigation 2026-11-18/codex 0.163 baseline`. New Rust regressions cover visible history boundaries, safe insertion and cursor tracking, pending output, prompt reversion, and missing authoritative completion text. Rust parsing passed for all 94 custom source files, JavaScript syntax checks passed, and stable embedded protocol exports match every checked-in JSON and TypeScript fixture. The one-job `cargo check --release --locked --offline -p codex-cli -p codex-tui -p codex-config --tests` passed, including the new regressions and personal-use fixtures. The core crate now uses a standard recursion limit of 256 to avoid the previously observed Rust 1.95 query-depth overflow; no check-only compiler wrapper is required. Test callers were adapted to the updated streaming, image-rendering, and OAuth configuration interfaces. Rust tests have been compile-checked, not executed; the complete upstream Rust suite was not run. All 14 local-only runtime checks passed against the new executable: table streaming in both native modes, full introduction/table/paragraph preservation, prompt reversion in both modes, missing and corrected final text, a completion longer than one screen, steady prose, resize plus reconciliation, popup navigation, both eight-size resize matrices with a long draft, and a real 31-second command with a 30-minute initial wait. The tests preserved shell history, asserted expected model-request counts, and used isolated dummy-auth homes and mock endpoints. These are tmux terminal checks, not new runs in the user’s active Terminal windows. The new 0.170.0 code-mode helper was not built or exercised.

The release build completed in 44 minutes 8 seconds. `Build/release/codex` reports `codex-cli 0.170.0`, is an arm64 Mach-O executable of 191,399,728 bytes, and declares macOS 12.0 as its minimum deployment target. SHA-256: `8a8d2fa7526a215c5381a7a1d8acc430728706af113dd04287d9f391cd480329`. It was built from source commit `aba610dbf2`. The final compiler command confirms optimization level 1, ThinLTO, one code-generation unit, and symbol stripping. Build metadata, logs, baseline failures, runtime captures, and `Runtime checks/Results.json` are retained under `Build/Investigation 2026-11-18/`. The retained build directory is approximately 5.5 GiB. Both installed managed profile binaries were rechecked and still match the November 8 SHA-256 above. No compilation or validation process remains running.

No installed package, launcher, profile setting, or running daemon has been changed by this source update. Future installation needs the matching 0.170.0 package resources and code-mode helper. Compilation retains one Cargo job, one code-generation unit, ThinLTO, optimization level 1, and macOS 12.0 deployment targeting. Dependency fetching used the exact pinned V8 commit to avoid downloading its full history; the source dependency revision was not changed.

## School-only installation — 2026-11-08

Jin authorized installation and then limited it to the school profile. The verified executable was installed in `/Users/jin/.codex-school/bin/Codex auto resume 0.163.0/Scrollback fixes package/bin/codex`, with SHA-256 `6a7ab1f817fd92ad8d0a08019a6e6eee3e9dbebea2cefa2c6b67e84ddea93d19`. Forty non-entrypoint helper/resource files were cloned from the existing 0.163.0 package and verified unchanged. The school package manifest labels this custom build separately. Only the `codex-school` fish function was redirected; its profile, proxy, certificate, and existing sandbox/approval arguments were preserved. A fresh fish shell passes the function syntax and version checks. Existing interactive fish shells can reload the function with `source /Users/jin/.config/fish/functions/codex-school.fish`.

The personal package, shared `codex-auto-resume` launcher, personal fish function, and personal managed server were not changed. The personal executable still has SHA-256 `895b1a73a704564c648245465f9501b6401a814b527c5df90e6fe8cd74ddad6e`, and its server remained PID 14925. The previous school fish function and daemon settings/PID metadata are retained in `/Users/jin/.codex-school/bin/Codex auto resume 0.163.0/Installation 2026-11-08/`.

School backend activation is deferred because this conversation is the only active school thread. A detached one-shot installer (PID 38547 at launch, reparented to PID 1) waits for every loaded school thread to be idle and for background commands to finish, requires a five-second quiet interval, and rechecks immediately before updating. It then runs the school package's `app-server daemon update --from-cli --yes` with an explicit school-only environment, verifies the managed binary checksum and server response, and records completion. It never sends a prompt or resumes a task. It cancels if the school daemon changes unexpectedly and times out without changing the backend if school stays busy for 30 minutes. The last verified state at handoff was `waiting_for_idle`, with no background commands and only this thread blocking. The authoritative eventual outcome is `Activation status.json` and `Activation.log` in that installation directory; this note does not claim the deferred backend update has already completed.

## Tested release with scrollback fixes — 2026-11-08

The updated executable is `Build/release/codex`, reports `codex-cli 0.163.0`, is an arm64 Mach-O executable of 173,701,200 bytes, and declares macOS 12.0 as its minimum deployment target. Its SHA-256 is `6a7ab1f817fd92ad8d0a08019a6e6eee3e9dbebea2cefa2c6b67e84ddea93d19`. It includes the personal-use policy changes and the TUI preview/resize fixes described below. The CLI release build completed in 31 minutes 24 seconds with one Cargo job, one release code-generation unit, optimization level 1, no debug information, symbol stripping, and ThinLTO. The final compiler flags were captured and confirm `lto=thin` and `codegen-units=1`; compiler CPU samples during the run were approximately one core. No check-only compiler override was needed for the executable or test builds.

Ninety-one targeted Rust tests passed with no retries, including all three new regressions, native history queue ownership, native clear operations, resize/reflow behavior, cursor repair, stream finalization, and list-picker navigation. The release test executable took 42 minutes 57 seconds to build; its selected tests then ran in approximately three seconds. An initial 80-test run had four cursor-color failures because this automation environment supplied `NO_COLOR=1` and `TERM=dumb`. The same executable passed all six cursor tests with colors enabled, and the complete corrected 91-test selection passed with `NO_COLOR` and `TERM_PROGRAM` unset and a truecolor-capable test terminal. No source changes or snapshot acceptance were needed to resolve those environment-dependent failures. The full upstream suite was not run.

Post-build checks against the new executable also passed: version/help; five native-scrollback scenarios (steady, resize, final-text reconciliation, resize plus reconciliation, and popup navigation after resizing); and both visible and append resize modes with a long unsent draft across eight sizes each. The streamed prefix appeared once, pre-launch shell history survived, live composer/footer checks passed, and resizing caused no extra model requests. Popup highlights moved Down and returned Up in `/model`, `/config`, `/tui`, and `/theme`. The tmux test launchers now explicitly unset inherited `NO_COLOR` so these probes exercise colored terminal output. The screenshot's exact event timing and every rare approval/elicitation popup state were not exhaustively reproduced.

The full-length direct-execution and code-mode smoke checks both passed with a real 31-second command, verifying the exposed 30-minute initial-wait ceiling and completion without polling/model round trips. Each used exactly two local mock model requests and completed in approximately 31.8–31.9 seconds. These checks used isolated dummy-auth test homes and mock model endpoints, not a live account or shared daemon. The existing matching 0.163.0 code-mode helper was reused; V8 and the helper were not rebuilt.

Logs, checksums, compiler settings, and macOS metadata are retained in `Build/Validation 2026-11-08/`. The previous release executable is retained there as `codex before scrollback fixes` with its original SHA-256 `85944017561ad3c9bcc61233a5f88b00ed869c97b8ca8c26e2ab5da9b7f60d9e`. Retained build data is approximately 8.2 GiB after validation, up from approximately 6.8 GiB at the start. No manual cleanup was performed. Installed packages, launchers, profile settings, and shared servers were not changed; installation remains manual. The TUI fixes themselves require only a new frontend, not a shared-server restart. The separate enterprise-policy changes require an updated backend too if they have not already been activated.

## Native-scrollback artifact review — 2026-11-07

The screenshot's matching saved task (`01a18b1e-7672-7cd1-929b-f5c334907c23`) contains one authoritative assistant message for the duplicated paragraph. The shorter prefix shown in the terminal is not another stored assistant response. Reading that task did not change or resume it.

Two narrowly scoped source fixes were added. `ChatWidget::flush_active_cell` now discards disposable assistant/plan preview cells instead of committing them as permanent history; the streaming controller retains the source and owns its eventual completion. Visible-history repair now samples current terminal geometry and reconciles cursor relocation before flushing queued history or repainting, and native viewport reconciliation records the new size immediately so the next draw cannot reinterpret its own raw cursor writes as resize movement. These close concrete rendering-invariant holes; the screenshot's exact event timing was not reproduced, and this is not a guarantee against every terminal-native reflow artifact. Neither fix purges native history or changes popup key bindings.

Three Rust regressions were added for assistant/plan preview flushing, preserving the streamed source through authoritative completion, and reconciling geometry before pending history insertion. A retained local Node/tmux harness at `codex-rs/tui/tests/native_scrollback_review.mjs` exercises steady streaming, resizing during streaming, mismatched final text, the combination of resizing and mismatched final text, and popup navigation after resizing. On the previously built executable, the assistant prefix appeared once in each scenario, and pre-launch shell history survived. `/model`, `/config`, `/tui`, and `/theme` all moved their highlighted row on Down and restored it on Up after resizing from 120×40 to 80×24 and back. The rare reported popup failure was not reproduced; approval/elicitation dialogs were not exhaustively tested. These executable probes are baseline checks, not runtime validation of the newly edited source.

The edited production source passed a one-job `cargo check --release --locked --offline -p codex-cli --bin codex` using Rust 1.95.0. The ordinary check-only pass hit an existing `codex-core` async-type query-depth limit; the successful pass used `Build/Scrollback review checks/rustc-check-wrapper.sh` to inject `recursion_limit="256"` only for that crate during checking. Core source and normal release compiler settings were not changed. A second one-job check, `cargo check --release --locked --offline -p codex-cli -p codex-tui --tests`, also passed with that check-only override, including the three new regressions. The Rust tests were compile-checked, not executed; no new test executable or full CLI was linked for this review. Existing unrelated unused-import/mutability/dead-code warnings were left unchanged.

The release executable remains the earlier enterprise-policy-free build with SHA-256 `85944017561ad3c9bcc61233a5f88b00ed869c97b8ca8c26e2ab5da9b7f60d9e`; it does not contain these TUI changes. Installed binaries, launchers, profile settings, and shared servers were not modified. Build artifacts and local test captures were retained, with the Build directory approximately 6.8 GB after both checks. A subsequent normal single-core release build is needed before manually installing these TUI fixes. These fixes affect only the frontend and do not themselves require a shared-server replacement or restart; already archived duplicate terminal rows are not retroactively removed.

## Enterprise-policy-free CLI build — 2026-11-07

The CLI's default Cargo feature set now enables `personal-use`. In that build, administrator policy is not loaded from macOS managed preferences, system `requirements.toml`, legacy `managed_config.toml`, or cloud-delivered config/requirements. Application network requirements and enterprise MCP identity selection are skipped too. Cloud-policy transport, caching, metrics, validation, and refresh modules are excluded in favor of inert compatibility loaders. Normal authentication, account entitlements, user/project/session settings, sandboxing, approvals, and ordinary MCP configuration are retained. Shared types and the non-personal library build remain for compatibility and upstream-mode testing; this is not a deletion of every policy type from the repository.

Twenty-four focused config tests passed: six new personal-use loader checks, six existing project-configuration checks, and twelve existing shell-environment checks. The new tests use malformed administrator inputs and a cloud getter that must never be called, while checking that user/session settings, a user-selected read-only sandbox, approval choices, and ordinary MCP settings survive. The complete upstream suite has not been run.

A first CLI build was started after these checks, then stopped with SIGINT when Jin requested more changes and a compile hold. Cargo exited with status 130, and no compiler processes remained. Generated artifacts were retained; the Build directory was approximately 2.4 GB at that stop. Jin subsequently authorized compilation to resume with one Cargo job, one release code-generation unit, and ThinLTO enabled.

The resumed release build completed successfully in 42 minutes 24 seconds using those settings. The executable is `Build/release/codex`, reports `codex-cli 0.163.0`, is approximately 166 MB, and declares macOS 12.0 as its minimum deployment target. Its SHA-256 is `85944017561ad3c9bcc61233a5f88b00ed869c97b8ca8c26e2ab5da9b7f60d9e`. The final compiler invocation was checked for `lto=thin` and `codegen-units=1`; sampled compiler CPU use was approximately one core. The Build directory was about 6.0 GB after completion, including retained earlier artifacts. No cleanup was performed.

Post-build local-only CLI smoke checks passed for both direct execution (0.6 seconds) and code-mode execution (0.7 seconds), each using exactly two mock model requests and verifying the exposed long-wait contract. Both exercised configuration startup successfully in this execution environment, without the previous managed-preference synchronization error. Their retained test homes are `/var/folders/65/jw8ljz6n6_xb41h0xczzm1c80000gn/T/codex-long-exec-wait-AhGu0R` and `/var/folders/65/jw8ljz6n6_xb41h0xczzm1c80000gn/T/codex-long-exec-wait-m2wUdR`. The matching existing 0.163.0 helper was linked at `Build/release/codex-code-mode-host` for the second check; V8 and the helper were not rebuilt. No live account or shared daemon was used for these checks.

Installed binaries, launchers, fish functions, profile settings, and shared servers were not modified. Jin will perform installation and binary updates manually. There are no compilation processes or installation/update jobs left running. To activate all of these changes, the custom CLI package and its shared server must both use the new executable; a frontend-only replacement does not update an existing daemon's policy loaders.

Future release builds retain the same settings: `codex-rs/.cargo/config.toml` sets `build.jobs=1`, `profile.release.codegen-units=1`, and `profile.release.lto="thin"`, and the build command below matches those values. Explicit environment or command-line overrides can still take precedence. The 24 focused config tests above were compiled before the quiet-build request; the post-build CLI checks used the new ThinLTO executable without another compilation.

The requested universal instruction-file refactor was investigated but not implemented because it is not trivial. `model_instructions_file` already replaces the base model instructions, `model_catalog_json` can supply model-owned message overrides, and existing `include_*_instructions` settings omit selected instruction families. Other instructions are distributed across compiled templates, generated tool descriptions/schemas, context fragments, skills, plugins, and external tools. Externalizing every string would require coordinated loading, validation, and propagation across those sources. Removing browser references also requires controlling the tool/plugin/skill sources that contribute them; editing the base prompt alone is not a complete browser disablement. No prompt overrides or browser settings were applied.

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
CARGO_TARGET_DIR='../Build' CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=1 \
CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_LTO=thin \
CARGO_PROFILE_RELEASE_OPT_LEVEL=1 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
CARGO_PROFILE_RELEASE_STRIP=symbols MACOSX_DEPLOYMENT_TARGET=12.0 \
cargo build --release -p codex-cli --bin codex
```

Use the same environment and `just test --cargo-profile release ...` for
focused tests; do not create a separate debug target tree. Monitor `du -sh
../Build` and stop before 10 GB. Retain installed binaries, source, and the
generated `Build` cache; Jin requested no further cleanup on 2026-10-17.
The matching official code-mode helper can be downloaded from the 0.170.0 GitHub release instead of compiling V8.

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
