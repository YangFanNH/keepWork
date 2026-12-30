<p align="center">
  <img src="site/assets/logo.svg" alt="keepWork" width="88" height="88" />
</p>

<h1 align="center">keepWork</h1>

<p align="center">
  <b>A third-party enhancement panel for the WorkBuddy desktop app</b><br />
  One-click account switching · Two-way session sync · Quota dashboard
</p>

<p align="center">
  <a href="https://github.com/YangFanNH/keepWork/releases/latest"><img alt="Version" src="https://img.shields.io/badge/version-2.9.0-2ea043"></a>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-4c8bf5">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey">
  <img alt="Host" src="https://img.shields.io/badge/WorkBuddy-5.12%2B-8b6cf5">
  <a href="https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YangFanNH/keepWork/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://yangfannh.github.io/keepWork/en/"><img alt="Site" src="https://img.shields.io/badge/site-yangfannh.github.io%2FkeepWork-1e3fa8"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b>
</p>

<p align="center">
  <a href="https://github.com/YangFanNH/keepWork/releases/latest"><b>Download</b></a> ·
  <a href="https://yangfannh.github.io/keepWork/en/">Landing page</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/YangFanNH/keepWork/issues">Issues</a>
</p>

> **Scope**　This is a third-party tool with **no affiliation, authorization or endorsement** from
> WorkBuddy or its rights holders. It **does not bypass official billing**: every account uses its own
> credentials, the same as doing it by hand. Whether multiple accounts suit the terms of the service you
> use is up to you. keepWork only reads and writes local data and never goes through a relay server.
> See [Disclaimer](#disclaimer).

<img src="site/assets/shots/panel-accounts.webp" alt="The keepWork panel: several accounts side by side, each with its own quota and check-in state" width="100%" />

---

## What it is

WorkBuddy itself allows only one signed-in account at a time. To use a second one you sign out, scan a
code, and wait for it to reload everything; each account keeps its own private history, so switching
means losing sight of the other.

keepWork fills that gap — a panel injected into the host renderer that **does not modify a single line
of the official installation**:

| What you used to do | What you do now |
|---|---|
| Sign out, scan, wait for a reload to switch | One click; the token stays valid, switch back any time |
| Two accounts, two separate histories | Two-way sync: groups, archives, unread and deletions all follow |
| Dig through each account to see today's usage | One quota card per account, with credit curves and a daily trend |
| Resend by hand when a run is interrupted | Interrupted runs resume automatically |
| Controls stop responding after a host upgrade, no idea why | A version badge sits next to the title and says so plainly |

**What it does not do**: it does not provide "multiple windows". WorkBuddy is single-instance, so one
installation runs one window; running two side by side would need separate data directories, which is a
different approach keepWork does not take. It solves the **cost of switching**, not parallelism.

---

## Features

### Accounts

- **One-click switching** — several accounts alive at once; sessions are checked to be idle first, so a switch cannot cut a running answer short
- **Per-account quota cards** — each account keeps its own quota, daily check-in, redemption orders and enterprise quota
- **Credit curves** — "earned" and "spent" curves plus a daily trend
- **Fake sign-out** — returns to the login page only; the token stays valid, so you can switch straight back
- **Account management** — notes, primary-account mark, import/export, silent login

### Sessions

- **Two-way sync** — content, title, group, archive, unread and deletion state move together
- **Three views** — by space, by time, by account, with search, per-account colour dots and conflicts pinned to the top
- **Real fork handling** — compare entry by entry, then keep one side, merge, or keep both; **nothing is ever overwritten silently**
- **Restorable deletions** — recover from the panel for 30 days
- **Batch and scheduled** — batch operations and scheduled auto-sync

### Enhancements

- **Resume interrupted runs** — detects a broken session and continues automatically
- **Staged prompts** — park an idea and send it later; it is removed after sending
- **Usage summary** — tokens, credits and model shown under each conversation
- **Snippets** — encrypted import/export and batch operations

### About

- **Compatibility badge** — an untested host version is called out instead of being passed off as fine
- **Temp-file cleanup** — client usage statistics and scheduled cleanup
- **Language and rendering** — Chinese/English switch and a software-rendering compatibility toggle

The panel itself can be dragged, resized, maximized and remembers its size; the floating ball can be
placed anywhere; events never leak into the host, so clicks cannot fall through. The right-hand
conversation rail is **native-first**: when the host's own rail appears it is used, and keepWork only
fills in when it does not.

---

## Screens

<table>
  <tr>
    <td width="50%">
      <img src="site/assets/shots/panel-sessions.webp" alt="Sessions tab grouped by account, the same conversation listed under both">
      <sub><b>Sessions</b>　grouped by account; the same conversation appears on both sides</sub>
    </td>
    <td width="50%">
      <img src="site/assets/shots/panel-enhance.webp" alt="Enhancements tab with four independent switches">
      <sub><b>Enhancements</b>　resume, staged prompts, usage, snippets — each switchable</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="site/assets/shots/panel-about.webp" alt="About tab: version number, language switch and temp-file cleanup">
      <sub><b>About</b>　version and compatibility, stated plainly</sub>
    </td>
    <td width="50%">
      <img src="site/assets/shots/panel-accounts.webp" alt="Accounts tab: accounts side by side, each with expiry and remaining quota">
      <sub><b>Accounts</b>　quota counted per account, never pooled</sub>
    </td>
  </tr>
</table>

> Screenshots come from a live panel; account names, phone numbers, session titles and working
> directories were replaced with sample values.

---

## Quick start

### Option 1: Release package (recommended)

1. Download the package for your platform from [Releases](https://github.com/YangFanNH/keepWork/releases/latest)
   (Windows: `Setup.exe` installer or `Portable.zip` portable — **do not mix them up**; Linux: `.deb`)
2. Run the installer; keepWork starts alongside WorkBuddy afterwards
3. Open the panel from the tray or the floating ball (the Windows tray menu can open the panel, open WorkBuddy, open the data folder, or quit keepWork)

To uninstall, run `uninstall-keepwork.cmd` in the repository root: it stops the daemon and watchdog and
removes shortcuts and the Programs entry, touching only keepWork's own files — not your maintenance
checkout or your data. Add `-RemoveData` to delete `%APPDATA%\keepWork` as well.

### Option 2: From source (development / forking)

This repository manages **only the source humans write**. The bundled Node runtime and the native
launcher are not committed and must be copied from a release package:

```bash
git clone https://github.com/YangFanNH/keepWork.git keepWork
cd keepWork

# The bundled Node runtime and node_modules are not in the repo; copy them from a release package
cp -r "/path/to/keepWork/scripts/runtime"      scripts/runtime
cp -r "/path/to/keepWork/scripts/node_modules" scripts/node_modules

# Build the native launcher yourself (Go >= 1.24); output goes to output/ then syncs to the repo root
pwsh -File scripts/build-windows-native.ps1 -OutputPath output/keepWork.exe

# Verify source integrity (137 invariants)
node tools/verify-sources.js
```

Then double-click `keepWork.exe` in the **repository root**. The copy in `output/` is only a build
artifact: the launcher derives its install directory from its own location, so from a subdirectory it
cannot find `scripts/` and will say so before exiting.

After that, configure hooks and the install directory once, following section 8 ("Restoring on a new
machine") of `docs/源码维护与版本管理-20261205.md`.

> First run needs `%APPDATA%\keepWork\workbuddy-target.json` (the installer writes it).
> Elevation, admin mode and the no-UAC launcher are covered in
> [First run and elevation](docs/首次运行与提权-20261219.md) (Chinese).

---

## How it works

```
WorkBuddy starts
   └─ keepWork injects arguments: --remote-debugging-port=<loopback> --remote-allow-origins=...
        └─ daemon.js connects over CDP
             ├─ reads the host renderer's account credentials and session store
             ├─ injects inject.js (the panel UI)
             └─ listens on 127.0.0.1 only, serving /api/* to the panel
```

- Loopback only; nothing goes through a relay server
- The panel talks to the daemon over `postMessage` plus local HTTP; the injected side only mounts objects
  under a `window.__wbs*` namespace and **does not rewrite native host APIs** (no patching of `fetch`,
  `XMLHttpRequest` or DOM prototypes)
- No host file is modified and nothing is re-signed, so official updates apply normally and keep working

---

## Requirements

| Item | Requirement |
|------|------|
| OS | Windows 10/11 x64, Linux (x64). A macOS build script exists but there is **no release artifact**; build it yourself |
| Host | WorkBuddy 5.12.x and newer; it tracks the latest official release |
| Node.js | ≥ 22.5 (`node:sqlite`), source deployments only |
| Access | Write access to `%APPDATA%\keepWork` on Windows; elevation is handled by the launcher |

---

## Data and privacy

- **Zero telemetry** — no crash reporting, install statistics or "anonymous usage data"; diagnostic logs stay on local disk
- **Redacted logs** — `wbSeedToken`, `accessToken` and COS signatures are never written to disk; logs rotate and are split by source
- **Credentials** — move only between the local filesystem and memory, with file ACLs tightened to the current user
- **Only three kinds of outbound traffic** — the host's own account/quota requests, model calls you initiate, and two **user-clicked** system-browser redirects (silent login authorization, official growth centre). There are no other external links in the panel
- **Where data lives** — app data in `%APPDATA%\keepWork`; host data in `%USERPROFILE%\.workbuddy` (read and rewritten)

Please report vulnerabilities privately; see [`SECURITY.md`](SECURITY.md).

---

## Known limitations

- **A mismatched host version fails silently** — the panel's selectors are worked out version by version against a real host. A new host version does not raise an error; controls simply stop responding or keep showing stale values. The panel raises a badge, but a real fix means re-testing against that version
- **No macOS artifact** — the build script is there (`scripts/build-mac-dmg.sh`) but requires a local `.app` shell that is not in the repository, so CI cannot build it either
- **Auto-update is disabled** — `UPDATE_SOURCES` is empty; upgrades are manual
- **The only listening surface is `127.0.0.1`** — other processes on the same machine can reach it; treat that as a known premise
- **Features duplicating native WorkBuddy were removed** — branch button, do-not-disturb, model/theme/automation tabs, avatar replacement, and so on live in the official settings

---

## Development

```bash
npm run check      # syntax + version + 137 source invariants + packaging integrity
npm test           # 35 regression suites (seconds)
npm run ci         # both of the above

node tools/run-tests.js session          # run only the suites whose filename contains "session"
```

### Read-only diagnostics (never modify data)

```bash
node --experimental-sqlite tools/diagnose-account-diff.js   # differences between two accounts
node --experimental-sqlite tools/diagnose-conflicts.js      # both sides of a conflict lineage
node --experimental-sqlite tools/diagnose-sets.js           # session sets
node tools/verify-sources.js --json                         # machine-readable invariant results
node tools/probe-host-hooks.js                              # host DOM hook probe (read-only)
```

`probe-host-hooks.js` is the first thing to run after a host upgrade: it only queries, never clicks, and
walks the right rail, action bar, session shell, message list and session rows that keepWork depends on,
telling you which feature will break if one is missing.

Diagnostics resolve the data directory by platform convention and accept `--data` / `--wb` / `--db` /
`--uid-a` / `--uid-b` overrides; see `tools/lib/local.js`. `tools/verify-*.js` is a different category:
it needs a real host over CDP, is run by hand, and is not part of `npm test`.

### Before committing

The `pre-commit` hook runs `node --check` + `verify-sources` + two core suites and blocks the commit on
failure. The hook config lives in `.git/config`, so **run this once after cloning**:

```bash
git config core.hooksPath tools/hooks
```

### Commits and versions

Conventional commits, with the body explaining *why* rather than *what* (`feat(credit): …` /
`fix(session-sync): …` / `docs: …`). One commit does one thing; see [`CONTRIBUTING.md`](CONTRIBUTING.md).

**Every change bumps the version**, through a single command:

```bash
node tools/bump-version.js <new-version>   # syncs daemon.js / package.json / README / README.en.md / CHANGELOG
node tools/check-version.js                # verifies they all agree
```

`DAEMON_VERSION` in `scripts/daemon.js` is the single source of truth: every build script greps it, so
editing any other file by hand leads to "About says A, installer says B".

### Building

```bash
# Native launcher (Go >= 1.24); output lands in output/ and is synced to the repo root
pwsh -File scripts/build-windows-native.ps1 `
  -OutputPath output/keepWork.exe `
  -GoPath "$env:USERPROFILE\.keepwork-toolchains\go1.27.5\bin\go.exe"

scripts/build-win-zip.sh          # Windows portable ZIP
scripts/build-win-installer.ps1   # Windows installer (requires Inno Setup 6)
scripts/build-linux-deb.sh        # Linux deb
scripts/build-mac-dmg.sh          # macOS DMG (requires a local .app shell)
```

Intermediate output goes to `output/` and release artifacts to `release/`; both are ignored.

### Layout

```
scripts/                 the product source (committed)
  daemon.js              background daemon: CDP connection, sync, quota, HTTP API
  inject.js              panel UI (injected into the host renderer; 1.6 MB single line, do not format)
  session-*.js           session sync, groups, lifecycle, forks, backups
  credit-*.js            quota, credits, usage ledger
  builtin/               built-in automation and wallpapers
  windows-native/        Go native helper
tools/                   validation, regression, read-only diagnostics, version tools
docs/                    post-mortems and maintenance notes (Chinese)
site/                    landing page (static, published via GitHub Pages)
```

Not committed: `scripts/runtime/` (bundled Node), `scripts/node_modules/`, `output/`, `keepWork.exe`,
`*.dat`, `release/` — see `.gitignore`.

---

## Docs

| Document | Contents |
|---|---|
| [`docs/源码维护与版本管理-20261205.md`](docs/源码维护与版本管理-20261205.md) | **Read this first**: what is versioned, the change workflow, recovery after an official update |
| [`docs/首次运行与提权-20261219.md`](docs/首次运行与提权-20261219.md) | First-run config, UAC-disabled environments, admin mode, the no-UAC launcher |
| [`docs/会话栏目重做与冲突修复-20261207.md`](docs/会话栏目重做与冲突修复-20261207.md) | Overall design of the panel and session sync |
| [`AGENTS.md`](AGENTS.md) | Project briefing and hard constraints for AI collaborators |

The full index is in [`docs/README.md`](docs/README.md). These documents are written in Chinese.

---

## Disclaimer

- This project is **not affiliated** with WorkBuddy. It is a third-party enhancement tool, and WorkBuddy
  and related marks belong to their respective owners.
- Check for yourself whether managing multiple accounts fits the terms of the service you use. This project
  **does not bypass billing** and provides no means of obtaining extra quota.
- The software is provided "as is", without warranty of any kind. The author is not liable for account,
  data or other losses arising from its use.
- The panel is injected through a loopback debugging port, which other processes on the same machine could
  in principle reach; assess that risk for your environment.

## License

Released under the **MIT** license; see [`LICENSE`](LICENSE). Third-party components bundled in the panel
(React, react-hot-toast, DOMPurify and others) carry their own licenses in their file headers.
