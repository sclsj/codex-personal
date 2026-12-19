# Apple silicon package archive

The [November 21 rollback](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-17d3cd2d5b8d) comes from commit `17d3cd2d5b8d`. The [December 14 package](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-9dce68e51ccf) includes the subsequent Astra and output-limit changes. Both report version 0.170.0, so use the commit ID to distinguish them.

These unofficial prereleases target Apple silicon Macs. Each release includes a compressed CLI package, its SHA-256 file and a link to the build. The tables cover 26 commits on the personal branch through December 14, 2026. Commits with an identical `codex-rs` tree share a row. See [all releases](https://github.com/sclsj/codex-personal/releases) for subsequent builds.

**CI** packages come from successful original workflow runs. **Rebuild** packages were compiled later from historical source and passed architecture, version and Code Mode smoke checks. A rebuild can differ from a locally compiled executable. Its smoke checks cover less than the full regression suite.

## Codex 0.170.0

| Source date | Release | Origin | Changes | Same Rust tree |
|---|---|---|---|---|
| 2026-12-14 | [`9dce68e51ccf`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-9dce68e51ccf) | CI | December 14 build with Astra support and configurable tool output limits | — |
| 2026-12-14 | [`97e85e37d9de`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-97e85e37d9de) | CI | Code Mode honors the configured output limit | — |
| 2026-12-14 | [`26191b5c02db`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-26191b5c02db) | Rebuild | Check both client version headers | — |
| 2026-12-14 | [`c09106f5d70a`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-c09106f5d70a) | Rebuild | Close standard input during the version test | — |
| 2026-12-14 | [`b2d1db9d3b49`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-b2d1db9d3b49) | Rebuild | Configurable client version for model discovery and inference | — |
| 2026-12-14 | [`930990e710de`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-930990e710de) | CI | Check indefinite waits on new and resumed requests | — |
| 2026-12-14 | [`89a93ea7c524`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-89a93ea7c524) | Rebuild | Fix wrapped rows when shrinking a tmux preview | — |
| 2026-12-14 | [`a6e19cea2914`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-a6e19cea2914) | Rebuild | Preserve fork input, quota status and terminal corrections | [`3b7d68580b`](https://github.com/sclsj/codex-personal/commit/3b7d68580b65acea8e020a460442ddd98b35b2ea), [`075220941a`](https://github.com/sclsj/codex-personal/commit/075220941a9c2f2ee1e398c013dfce8b7998dc76) |
| 2026-12-14 | [`ba7e68506024`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-ba7e68506024) | CI | First Apple silicon CI package, with desktop promotion hidden | [`c0060d4021`](https://github.com/sclsj/codex-personal/commit/c0060d402161ac7150a274021bb5c860de91a9bc) |
| 2026-11-21 | [`17d3cd2d5b8d`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-17d3cd2d5b8d) | Rebuild | November 21 rollback with quota-paused agent status | — |
| 2026-11-21 | [`5ac1f88da8d5`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-5ac1f88da8d5) | Rebuild | Explain why an agent wait ended | — |
| 2026-11-18 | [`aba610dbf239`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-aba610dbf239) | Rebuild | 0.170 compatibility fixes and native history tests | [`81c61295a2`](https://github.com/sclsj/codex-personal/commit/81c61295a2c42ee4a0cbe45acaf28e818cb0012f), [`734133d956`](https://github.com/sclsj/codex-personal/commit/734133d95648852e7383e393e7ed8003ded804f7) |
| 2026-11-18 | [`0407a697f66b`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.170.0-0407a697f66b) | Rebuild | Initial 0.170 merge and native history repair | — |

## Codex 0.163.0

| Source date | Release | Origin | Changes | Same Rust tree |
|---|---|---|---|---|
| 2026-11-18 | [`7b93f26e7ba3`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-7b93f26e7ba3) | Rebuild | Final 0.163 snapshot with scrollback changes | — |
| 2026-10-29 | [`f32b0dc5cc43`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-f32b0dc5cc43) | Rebuild | Regression fixture fixes | [`2ab44d9a59`](https://github.com/sclsj/codex-personal/commit/2ab44d9a59e4a243bc04ec475e7015099f82df15), [`1bbecebed2`](https://github.com/sclsj/codex-personal/commit/1bbecebed243f838743b957cb37b638a2c7c05d2) |
| 2026-10-27 | [`739841226d49`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-739841226d49) | Rebuild | Fork before the active prompt | — |
| 2026-10-27 | [`d70299c5668b`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-d70299c5668b) | Rebuild | Show quota pauses and subagent activity | — |
| 2026-10-23 | [`00793ecce882`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-00793ecce882) | Rebuild | Resume after quota resets | — |
| 2026-10-22 | [`583aa3bedcab`](https://github.com/sclsj/codex-personal/releases/tag/personal-0.163.0-583aa3bedcab) | Rebuild | Initial customized 0.163 baseline | — |

## Verify a download

Download both assets into an empty directory. For the November 21 package, run

```sh
shasum -a 256 -c codex-personal-0.170.0-17d3cd2d5b8d-aarch64-apple-darwin.tar.gz.sha256
```

After verification, extract the package into a separate folder and check `customBuild` in `codex-package.json` before selecting it for a daemon. Changing the selected daemon can interrupt active work.

## Rebuild and publish

The [historical build workflow](https://github.com/sclsj/codex-personal/actions/workflows/personal-rebuild.yml) defaults to the November 21 commit. The [archive workflow](https://github.com/sclsj/codex-personal/actions/workflows/personal-archive.yml) checks the source, artifact digest, package checksum and manifest before publishing a successful personal build. It preserves existing releases. To retry archiving, supply the successful build run ID while its artifact is available.
