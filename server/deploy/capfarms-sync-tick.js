#!/usr/bin/env node
// capfarms-sync-tick - ticks one step of the Sync & Update tab (app_settings/sync_checklist) for a project.
// Called over SSH by the project update windows on the home PC (C:\Claude\Projects\Fast_Sync\Update_Window.ps1)
// when a step passes, so the tab follows the window without hand ticks:
//     capfarms-sync-tick <key> 1|2|3|closed [forced|last]
// Same rules as the tab: ticking step n keeps the steps before it (fills any that are missing), drops the later
// ones and the Closed tick; step 3 (or any step with "last", for a project with fewer steps such as the
// one-step HTML Collections) sets "completed"; "closed" needs the last step ticked. Installed on the web server
// as /usr/local/bin/capfarms-sync-tick (server/deploy/sync-repository-server.sh does not install it: copied by hand).
'use strict';
const fs = require('fs'), path = require('path');
const DIR = process.env.DATA_DIR || '/srv/data/capulongfarms-repository';
const FILE = path.join(DIR, 'app_settings.json');
const [key, what, flag] = process.argv.slice(2);
if (!/^[a-z]{1,40}$/.test(key || '') || !/^(1|2|3|closed)$/.test(what || '') || (flag && !/^(forced|last)$/.test(flag))) {
  console.error('usage: capfarms-sync-tick <key> 1|2|3|closed [forced|last]'); process.exit(2);
}
let col = {};
try { col = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const doc = col.sync_checklist = col.sync_checklist || {};
const projects = doc.projects = doc.projects || {};
const st = projects[key] = projects[key] || {};
const now = new Date().toISOString();
let steps = Array.isArray(st.steps) ? st.steps.slice(0, 3) : [];
if (what === 'closed') {
  const ticked = steps.filter(Boolean).length;
  if (!(ticked >= 3 || (ticked && st.completed && st.completed === steps[steps.length - 1]))) {
    console.log(`SKIP ${key} closed: the last step is not ticked`); process.exit(0); }
  st.closed = now;
} else {
  const n = Number(what);
  steps = steps.slice(0, n - 1);
  while (steps.length < n - 1) steps.push(now);       // a step the window passed earlier but did not tick
  steps.push(now);
  st.steps = steps;
  delete st.closed;
  if (n === 1) delete st.forced;
  if (flag === 'forced') st.forced = now;
  if (n === 3 || flag === 'last') st.completed = now;
}
doc.lastModified = now;
// write the way the repository service does (temp file + rename), owned like the original
const tmp = FILE + '.tick.tmp';
fs.writeFileSync(tmp, JSON.stringify(col));
try { const s = fs.statSync(FILE); fs.chownSync(tmp, s.uid, s.gid); fs.chmodSync(tmp, s.mode & 0o777); } catch (e) { /* new file */ }
fs.renameSync(tmp, FILE);
console.log(`OK ${key} ${what}${flag ? ' ' + flag : ''}`);
