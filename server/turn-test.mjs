// The relay users: made and dropped one at a time.
//
// A hand-over drops one user and makes another in the same instant. The
// two writes must not run side by side, and a database held by somebody
// else must be waited for. Run from this directory: `npm run test:turn`.
// The second half wants the sqlite3 command; without it, it says so.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const DIR = mkdtempSync(`${tmpdir()}/duetto-turn-`);
process.env.DEVICES_FILE = `${DIR}/devices.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
const check = (what, ok, seen) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) { failed += 1; if (seen !== undefined) console.log('     seen:', seen); }
};

/** What turn.js says, kept to be looked at. */
const said = [];
for (const k of ['log', 'warn']) {
  const real = console[k].bind(console);
  console[k] = (...a) => (String(a[0]).startsWith('[duetto]') ? said.push(a.join(' ')) : real(...a));
}
/** Waits until so many writes have ended, well or badly. */
async function ended(n, within = 9000) {
  const by = Date.now() + within;
  const count = () => said.filter((l) => l.includes('relay user')).length;
  while (count() < n && Date.now() < by) await sleep(20);
  return count() >= n;
}

/** turn.js reads its settings once, as it is loaded: a fresh one for each. */
async function load(name, env) {
  for (const k of ['TURN_DB', 'TURN_REALM', 'TURN_ADMIN_CMD']) delete process.env[k];
  Object.assign(process.env, env);
  said.length = 0;
  return import(`./src/turn.js?${name}`);
}

try {
  // --- a script that cannot bear company, as the database cannot
  const cmd = `${DIR}/admin.sh`;
  writeFileSync(cmd, `#!/bin/sh
mkdir "${DIR}/busy" 2>/dev/null || { echo "database is locked" >&2; exit 5; }
sleep 0.2
echo "$1 $2" >> "${DIR}/done"
rmdir "${DIR}/busy"
[ "$2" != "$(cat "${DIR}/refuse" 2>/dev/null)" ] || { echo "refused" >&2; exit 1; }
`);
  chmodSync(cmd, 0o700);
  let turn = await load('script', { TURN_ADMIN_CMD: cmd });
  turn.drop('old-phone');
  turn.credentialsFor('new-phone');
  turn.drop('third-phone');
  check('three writes at once all end', await ended(3), said);
  check('and none fails', !said.some((l) => l.includes(' not ')), said);
  const order = readFileSync(`${DIR}/done`, 'utf8').trim().split('\n');
  check('in the order they were asked', order.join() === [
    `del ${turn.userFor('old-phone')}`, `add ${turn.userFor('new-phone')}`, `del ${turn.userFor('third-phone')}`,
  ].join(), order);
  check('the new phone has its own user', turn.credentialsFor('new-phone')?.username === turn.userFor('new-phone'));

  said.length = 0;
  const bad = turn.userFor('bad-phone');
  writeFileSync(`${DIR}/refuse`, bad);
  turn.drop('bad-phone');
  turn.drop('next-phone');
  await ended(2);
  check('a user that stayed is named', said.some((l) => l.includes(`${bad} not dropped`)), said);
  check('and the write after it is made all the same', said.some((l) => l.includes('dropped for phone next-phone')), said);

  // --- the real thing
  if (spawnSync('sqlite3', ['--version']).status !== 0) {
    console.log('SKIPPED the database itself: no sqlite3 command here');
  } else {
    const db = `${DIR}/turndb`;
    const sql = (q) => spawnSync('sqlite3', [db, q], { encoding: 'utf8' }).stdout.trim();
    sql('CREATE TABLE turnusers_lt (realm varchar(127) default \'\', name varchar(512), hmackey char(128), PRIMARY KEY (realm,name));');
    turn = await load('database', { TURN_DB: db, TURN_REALM: 'example.org' });
    const old = turn.userFor('old-card');
    sql(`INSERT INTO turnusers_lt VALUES('example.org','${old}','x');`);

    // Somebody else holds it for a second and a half.
    const holder = spawn('sqlite3', [db], { stdio: ['pipe', 'pipe', 'inherit'] });
    holder.stdin.write('BEGIN EXCLUSIVE;\nSELECT \'held\';\n');
    await new Promise((r) => { holder.stdout.once('data', r); });
    const since = Date.now();
    turn.drop('old-card');
    turn.credentialsFor('new-card');
    setTimeout(() => holder.stdin.end('COMMIT;\n'), 1500);
    check('a held database is waited for', await ended(2) && Date.now() - since >= 1400, said);
    check('and neither write fails', !said.some((l) => l.includes(' not ')), said);
    const names = sql('SELECT name FROM turnusers_lt;');
    check('the old user is out, the new one in', names === turn.userFor('new-card'), names);
  }
} finally {
  if (existsSync(DIR)) rmSync(DIR, { recursive: true });
}
console.log(failed ? `${failed} FAILED` : 'all well');
process.exit(failed ? 1 : 0);
