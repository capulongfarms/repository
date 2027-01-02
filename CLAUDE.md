# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A single-file web app (`index.html`, ~1537 lines) for managing portal credentials and software repository metadata. All logic, styles, and markup live in one file with no build step. Data lives in the farm's own repository service on the home VM (`server/server.js`, `/api` on the same site, behind Cloudflare Access) — **Firebase/Firestore was removed on 2026-12-03 and its database emptied; do not reintroduce it.** localStorage holds a read-only fallback copy (passwords always encrypted). Served at `https://repository.capulongfarms.org` (the old GitHub Pages copy is retired).

## Running the App

Use https://repository.capulongfarms.org. Opened from `file://` there is no `/api`, so the page shows only the last local copy (read-only). For local development run the real service unauthenticated on loopback and let it serve the page too:

```powershell
$env:ALLOW_UNAUTHENTICATED='1'; $env:PORT='8766'; $env:DATA_DIR='<temp dir>'; $env:DEV_STATIC_DIR='c:\Claude\Projects\Repository'; node server\server.js   # then http://127.0.0.1:8766/
```

## Architecture

**Single global state object `S`** holds all runtime state: current tab, loaded records, auth session, crypto key, filter/sort state, etc.

**Five collections** (one JSON file each in `/srv/data/capulongfarms-repository/<col>.json`, daily snapshots in `snapshots/`):
- `portal_records` — credential entries (name, url, username, password, otp, remarks, active). The `password` field is AES-GCM encrypted before every write. The `active` boolean (default `true`) controls visibility in the table. Legacy records with old field names (portalDescription, portalAddress, loginAccount) are auto-migrated on load via `migratePortalFields()`, which also back-fills `active: true` on records that predate the field.
- `repo_records` — repository metadata (22 fields: local paths, VS Code workspace, GitHub, Firebase project ID, Cloudflare, Railway, PayMongo, status, primary URL, tech stack, deployment platform, auth method, data storage, remarks) plus an `active` boolean (default `true`). Each record also carries `createdAt` and `lastModified` timestamps (auto-set; not in `REPO_FIELDS`, excluded from export/import).
- `backups` — snapshot documents for disaster recovery
- `app_settings` — admin password hash (`passHash`) and app config
- `home_links` — hosted-portal links added from the Home tab (`+ Add Portal`): name, url, description, icon, createdAt, lastModified. Add/Edit need no auth; Delete uses `requireAdmin`. Not part of Backup/Restore/Export.

**Auth layer:** SHA-256 password hashing (via SubtleCrypto), 5-attempt lockout, session stored in memory only (`S.adminSession`).

**Encryption layer:** AES-256-GCM client-side encryption for portal passwords.
- Key derived from admin password via PBKDF2 (100,000 iterations, salt `repo-portal-v1`) on login — stored in `S.cryptoKey`, never persisted.
- Encrypted values stored as `enc:<ivBase64>:<ciphertextBase64>`.
- `encryptField(val)` / `decryptField(val)` handle encryption/decryption transparently.
- `loadPortal()` decrypts all passwords after fetching from the server — in-memory records are always plaintext.
- On sign-out, `S.cryptoKey` is cleared.

**PIN protection:** `pinProtect(cb)` always re-prompts for the admin password regardless of session state. Used for Backup, Restore, Export, Import, Clear All, Clear Backups, and (since 2026-12-20, owner's request) every Edit and Delete button in Portals and Repositories: the row ✏️ Edit / 🗑 Del buttons and the repo panel's "Edit Datafields". Add (Portal and Repo) requires no auth. The Home tab's link Delete still uses `requireAdmin(cb)`, which prompts only when `S.adminSession` is false. `savePortalRecord`, `saveRepoEdit`, and `newRepoRecord` carry no session guards (the guard is on opening the editor). The Portals table's Actions column is sticky on the right so it stays visible when the table scrolls sideways.

**Encryption migration:** `migrateEncryption()` re-encrypts all portal passwords when the admin password changes. Decrypts with the old key, re-encrypts with the new key, updates the password hash, and refreshes `S.cryptoKey` — all in one operation. Handles collections of any size via 500-doc batch chunks.

**UI structure:** Tab-based navigation — Home (default), Portals (portal DB), Repositories (repository DB), Settings. The old Overview tab was removed on 2026-12-30 (owner's request): its figures are now one row of cards at the top of Home (`#ov-stats`, drawn by `renderOverview()`) — Portal Records and Repositories open their tabs, Hosted Portals and HTML Collections scroll to their sections. Repositories uses a split-panel layout (list on left, detail/edit on right). Modals handle add/edit for Portal DB. Settings tab order: Change Admin Password → Migrate Encryption Key → Portal Database → Repository Database → App Settings → App Information.

**Active/inactive records:** Both databases support an `active` boolean field. Inactive records show as strikethrough (`opacity:.45; text-decoration:line-through` via `.inactive-row` CSS). Each toolbar has a "Show inactive" checkbox (`portal-show-inactive` / `repo-show-inactive`) — unchecked by default, so only active records are displayed. The portal modal has an "Active record" checkbox (`pf-active`). The repo detail panel shows a Status row (read-only badge in view mode, checkbox in edit mode). Export includes an `Active` column (`Yes`/`No`); import reads it back. `migratePortalFields()` and the repo localStorage fallback both back-fill `active: true` so old records are never accidentally hidden.

**Home tab:** cards for the single-file HTML pages in `collections/` plus hosted-portal links. The page list comes from `collections/collections.js` (`window.COLLECTIONS = {files, links, pin, exclude}`), loaded with a plain `<script src>` so it works on `file://`. It is generated by `collections/Update-Collections.ps1`, which keeps hand-edited `description`/`icon`/`titleOverride`, `links`, `pin` (always first; default `dashboard.html`) and `exclude` (default `Collections.html`, the automation portal source). Links shown = manifest `links` (read-only, tagged "collections.js") + server `home_links` (editable). **Since 2026-12-05 every hosted portal is in `home_links`** and the manifest's `links` is empty (also the generator's default), so all of them can be edited and deleted on the page; a link re-added to the manifest would show twice. The `fallback` flag (striped card) is kept by the Edit modal's merge-save but cannot be set from it. **Groups (since 2026-12-30):** both sections are shown under subject headings, in the order of `HOME_GROUPS` in index.html. The owner wants **Farm, Family, Faith, Learning & Others** for hosted portals, and the **same plus Work** for collections (Family includes personal pages, health, home and finance; Faith, Learning & Others takes faith, learning, travel, design and anything without a group — the fallback passed to `homeGrouped`). A hosted portal's `group` is set in the Edit Portal window; a collection's `group` is in collections.js (written with `&` as `\u0026`), guessed by `Get-Group` in Update-Collections.ps1 (keyword rules `$GroupRules` for Farm, Work, Family in that order, first match wins, otherwise Faith, Learning & Others) when a page first appears and then kept like a hand edit. Pinned files come first within their group; search also matches the group name. The Capulong Farms leaf icon is for farm sites only (owner's rule). `safeUrl()` only allows http(s). If the manifest is missing (e.g. GitHub Pages) Home shows how to build it.

**Sync & Update tab (since 2026-12-31):** one row per hosted project, from collections.js `projects` (key, name, icon, site, local, script, steps[{title, tip}]; kept by Update-Collections.ps1 like a hand edit). Columns: Step 1–3, **Closed**, Status. Ticks live in `app_settings/sync_checklist` (`projects[key] = {steps:[iso…], completed, closed, forced}`). The goal (owner's request): after ▶ Run and the Sync, everything runs and closes by itself; the only stop is a failed step.
- **▶ Run / 📂 Folder** are `capfarms-sync:<key>` / `capfarms-sync:folder-<key>` links, registered per user by `local\Register-SyncLink.ps1` (HKCU, `-Remove` undoes it) and handled by `local\Start-SyncUpdate.ps1`: fixed whitelist of batch files and folders, one window per project (a second click brings it to the front), refusals in `local\launcher.log`. `local/` is gitignored.
- **One shared window** for the 8 projects with an update script (Authority, Medical, Payment, Gallery, Tour, Quran, Madinah, and since 1 Jan 2027 the Farm Model Portal `farm` = dashboard.capulongfarms.org, script in `C:\Afiq\CapulongFarms\Project Details\0MasterPlan\portal\`): `C:\Claude\Projects\Fast_Sync\Update_Window.ps1` (`Show-UpdateWindow`). Step 1's first button (1a, the only one the owner presses) is drawn dark green with bright yellow bold text, so it stands out (owner's request; `Set-1aLook`). Once Step 1 has passed, or while a step runs, it turns white with dark-green text (Windows draws a disabled button's text grey, which is unreadable on green). Each script keeps its own step jobs and passes Steps/Buttons, `Watch`/`WatchPress`, `Chain`/`ChainCheck`/`ChainFrom`, `SyncKey` (its collections.js key) and `ClosePages` (local pages to close). Opens maximized; comes to the front after every step. `UPDATE_WINDOW_SNAPSHOT=<png>` renders it off-screen (`UPDATE_WINDOW_SNAPSHOT_FULL=1` at screen size).
- **Step 2** mirrors PC → NAS with the shared engine `C:\Claude\Projects\Fast_Sync\Fast_Sync_Core.ps1` (Mirror + AutoDelete, no confirmation: the PC is always the source, owner's decision; `_xxx` folders are mirrored too, they are only kept off the websites).
- **Auto-chain:** the Step 1 tick box "Mirror + publish after each Sync" (ticked by default). After a new Sync (seen by `Watch`, or a `ChainFrom` button: Gallery/Quran 1a, Madinah Sync now) the window runs Check → Mirror → Publish (no confirm question) and stops at the first failed step.
- **⚠ Force publish** unlocks once Step 2 has been *run*, even if it failed (owner's compromise: 1–2 files missing on the NAS must not hold up publishing). It is **never chained**: always a manual, confirmed press (owner's rule). The family and Madinah publish scripts take `--force` and print `FORCED: n`; the tab shows "⚠ forced".
- **Ticks from the windows:** every passed step runs `ssh root@192.168.0.123 capfarms-sync-tick <key> 1|2|3|closed [forced|last]` (source `server/deploy/capfarms-sync-tick.js`, copied by hand to `/usr/local/bin/capfarms-sync-tick`; it edits `app_settings.json` like the service does: temp file + rename, same owner; `last` completes a project with fewer than 3 steps; `closed` needs the last step ticked).
- **Closing:** after Step 3 passes with the tick box on, the window counts down 5 s (untick to keep it open), ticks Closed, closes the `ClosePages` tabs in Chrome (UI Automation, matched by the start of the page `<title>`, so a hosted copy with the same title closes too), selects the Chrome tab "Repository Portal" and closes itself.
- **HTML Collections** has no window: after a successful **Y** publish, `Publish-Repository.bat` runs `C:\Claude\Projects\Fast_Sync\Sync_Finish.ps1 -Key collections -Steps 1` (ticks Publish with `last` and Closed, selects the Repository Portal tab). Its console closes after 15 s on every ending (N/P publish nothing and tick nothing). The nightly `Sync-Collections.ps1` never ticks.
- **The tab** re-reads the ticks every 15 s and on focus while it is open, and re-reads them before every hand tick / ↺ Start again, so it never overwrites a window's ticks. By hand: only the next step can be ticked, only the last one unticked.
- **Gotchas:** a step job must start python / Git Bash with `Diagnostics.ProcessStartInfo` (UseShellExecute off, input redirected and closed, output read as it comes): `Start-Process -NoNewWindow` hangs for ever inside the window's background job (Quran Step 1, 31 Dec 2026). Load `UIAutomationClient` before using any `[Windows.Automation…]` type. PowerShell names ignore case: inside `Show-UpdateWindow`, `$W` is the settings and `$n` a step number, never reuse `$w`/`$N`.
- **Still manual:** the Cloudflare purge of `/quran/` after a Quran publish (planned: a purge-only API token the owner creates).

**Data layer:** `window._db` (top of index.html) is a small adapter that mimics the Firestore compat calls the code uses — `collection().get()/add()`, `doc().get()/set(data,{merge})/update()/delete()`, `batch().set/update/delete/commit()` — over `fetch('/api/...')` same-origin (the Access cookie rides along). The server (`server/server.js`, Node 18, no npm, port 8083, same design as the automation service) verifies the Cloudflare Access JWT on every request, refuses unknown collections, and applies a batch all-or-nothing. Excel imports are one batch. Deploy: `server/deploy/sync-repository-server.sh` (`--install` first time); its env file is `/etc/capulongfarms-repository.env` and `CF_ACCESS_AUD` is filled by `publish-repository.sh --go-live` from the Access redirect's `kid`.

**Passwords are never stored in plain text** — not on the server, not in `backups/portal_backup` (`backupPortal` re-encrypts; `restorePortal` encrypts any old plaintext), not in localStorage (`cachePortal()`). The old Firestore backup held 242 plaintext passwords; it was deleted 2026-12-03.

**`getHash()`** falls back to the default password only when the server answers that no hash exists — never because it was unreachable.

**Offline handling:** if `/api` cannot be reached, the page loads the localStorage copy (portal passwords decrypted in memory only) and says so in a toast. A status dot shows connectivity state.

**Dependencies (all CDN, no npm):**
- XLSX.js v0.18.5 (Excel import/export)
- Google Fonts (IBM Plex Sans/Mono)

## Key Patterns

- UI interactions use direct `onclick` handlers and imperative DOM manipulation — no virtual DOM or reactive framework.
- Toast notifications for feedback; all async operations are `async/await`.
- Excel import maps column headers to field names; export serializes the active collection to `.xlsx`.
- Backup/restore snapshots the entire collection as a single server document (`portal_backup`, `repo_backup`, `settings_backup` docs in the `backups` collection).
- `clearBackups()` deletes all three snapshot docs; PIN-protected.
- Batch deletes/updates are chunked at 500 docs (a Firestore-era limit; the server accepts up to 5000 ops per batch).
- `lastModified` is stamped on every repo record save (`saveRepoEdit`) and create (`newRepoRecord`); displayed read-only at the bottom of the detail panel via `fmtDate()`. Not part of `REPO_FIELDS` so it is never exported or imported.
- There are no seed functions — `seedPortal()` and `seedRepo()` have been fully deleted.

## Firebase (retired)

The old Firestore project `repository-15ce3` was emptied on 2026-12-03 (last state: `Files/firestore_backup_2026-12-03.json`). On the same day it was locked with deny-all rules and then **deleted** by the owner (Google purges it after 30 days). The owner's decision: the GitHub Pages/Firebase version of this portal stays off forever — never re-enable it.

## Deployment

**Primary (private): `https://repository.capulongfarms.org`** — self-hosted on web-server 192.168.0.123 (Caddy `@repository` block, files in `/srv/www/repository.capulongfarms.org`, Cloudflare tunnel "web apps", Cloudflare Access app "Repository" allowing the owner's email only; data service `capulongfarms-repository` on 127.0.0.1:8083 behind Caddy `/api/*`). Publish with `Publish-Repository.bat` (rebuilds collections.js, then runs `publish-repository.sh` in Git Bash; Twingate + `~/.ssh/id_nas`). It sends only index.html, robots.txt, collections.js and the files listed in it; Caddy 404s everything else. `publish-repository.sh --go-live` adds the tunnel line once, and refuses unless the Access gate already answers 302. Full procedure: `collections/Collections-Update-Runbook.pptx`.

**Auto-publish of collections:** scheduled task "Repository collections sync" runs `Sync-Collections.ps1` (repo root, gitignored) daily at 21:10 (catches up if the PC was off). It fingerprints `collections/*.html`, index.html and collections.js (minus `generated`), and only when that changed runs Update-Collections.ps1 + `publish-repository.sh`; state in `collections/.last-sync`, log in `collections/sync.log`. It never touches git (collections are private).

**Page data on the VM (`page_data`):** pages listed under `sync` in collections.js keep their browser localStorage on the VM. `publish-repository.sh` inlines `collections/vm-storage.js` as the first `<head>` script of the published copy only (masters untouched). It loads `/api/c/page_data/<file>` synchronously before the page runs, mirrors `localStorage.setItem/removeItem/clear` back with PUT about 1 s later, and sends `X-Base-SavedAt`; the server answers 409 if the record changed since, and the add-on then stores its copy as `<file>.unsynced-<time>` instead of overwriting. Opened from `file://` it does nothing. IndexedDB is not synced: for pages in the add-on's `NO_IDB` list (Expenses.html) `indexedDB.open` is made to fail, so the page uses its own localStorage fallback, which is synced. The add-on also sets `window.__vmStorage`; Solar (master `C:\Claude\Projects\Pelco\solar.html`) then keeps its three SQLite databases in localStorage (`solar:data:ph|my|sizing`, base64) instead of IndexedDB, blanks `vision_api_key` in the VM copy and keeps the Anthropic key per browser in IndexedDB (`apikey:data:<site>`), and moves an older IndexedDB copy across on first open.

**Off-VM data copy:** Windows scheduled task "Repository data backup" (daily 21:00, catches up when the PC was off) runs `server/deploy/Pull-RepositoryBackup.ps1`, which pulls the data JSON files over SSH into `Files/vm-backups/repository-data-<stamp>.tar.gz` (kept only when changed, 90 days; log in `backup.log`). Passwords stay encrypted in it.

`collections/`, `Files/` and the publish scripts are in `.gitignore` — never commit them (the GitHub repo is public).

**GitHub (public, code only):** `capulongfarms/repository`, remote `https://github.com/capulongfarms/repository.git`. Kept by the owner as a code fallback in case the VM fails. GitHub Pages was turned off on 2026-12-03 (`capulongfarms.github.io/repository` no longer serves the app); pushing to `main` deploys nothing.

## Password Change Sequence

When changing the admin password, use one of these two approaches:

**Using the Migration Tool (Settings → Migrate Encryption Key):**
1. Export — save a local Excel backup as a safety net
2. Migrate Encryption Key — re-encrypts all records and changes the password in one step

**Manual approach (if migration tool unavailable):**
1. Export — save local Excel backup
2. Clear All — wipe the server copy
3. Change Admin Password — update the hash
4. Re-import — data comes back encrypted with the new key
