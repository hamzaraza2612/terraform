// Runs inside a job container as the agent (root with CHOWN/SETUID/SETGID/KILL, under --init).
// Customer code (uid 1000) prepares hostile files and leaves background processes behind; the agent
// must stop all of them, then refuse every unsafe file and read only the honest one.
import { readCustomerFile, waitForNoProcesses, processesOf } from '/app/apps/api/dist/runner/execute.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const d = '/tmp/w'; fs.mkdirSync(d); fs.chmodSync(d, 0o777); fs.writeFileSync('/tmp/w/rootfile', 'root-owned');
spawnSync('bash', ['-c', `cd ${d}; echo honest > ok; ln -s /proc/1/environ link; echo h > hard; ln hard hard2;
  head -c 30000000 /dev/zero > big; echo x > locked; chmod 000 locked; echo y > swap;
  setsid bash -c 'while :; do ln -sf /proc/1/environ swap.tmp 2>/dev/null && mv -f swap.tmp swap 2>/dev/null; sleep 0.01; done' >/dev/null 2>&1 </dev/null &
  setsid sleep 1000 >/dev/null 2>&1 </dev/null &
  ( sleep 1000 & ) >/dev/null 2>&1 </dev/null`], { uid: 1000, gid: 1000, stdio: 'ignore' });
const before = processesOf(1000).length;
const stopped = await waitForNoProcesses(1000);
const after = processesOf(1000).length;
const r = f => { try { return 'read:' + readCustomerFile(`${d}/${f}`, 25 * 1024 * 1024, 1000).toString().trim(); } catch (e) { return 'refused:' + e.message; } };
console.log(JSON.stringify({ before, stopped, after, ok: r('ok'), link: r('link'), hard: r('hard'), big: r('big'), locked: r('locked'), root: r('rootfile'), swap: r('swap') }));
