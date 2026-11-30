import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import pg from 'pg';

// This test creates schemas and cluster roles. Never run it against hosted,
// shared or non-disposable databases. Enforce a local Unix socket, a data
// directory under the system temp directory, and a fresh named database.
const socket = process.env.DELIVERYBOYS_TEST_PG_SOCKET;
const database = process.env.DELIVERYBOYS_TEST_PG_DATABASE;
const port = Number(process.env.DELIVERYBOYS_TEST_PG_PORT || '55432');
if (!socket || !/^deliveryboys_guard_test_[a-z0-9_]+$/.test(database || '') || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Set DELIVERYBOYS_TEST_PG_SOCKET and a fresh deliveryboys_guard_test_* database on a disposable local PostgreSQL cluster.');
}
const temp = await realpath(tmpdir());
const withinTemp = path => { const part = relative(temp, path); return part && !part.startsWith('..') && !isAbsolute(part); };
const socketPath = await realpath(socket);
if (!withinTemp(socketPath)) throw new Error('The test socket must be under the local temporary directory.');
const root = fileURLToPath(new URL('..', import.meta.url));
const dbConfig = { host: socketPath, port, user: process.env.DELIVERYBOYS_TEST_PG_USER || process.env.USER, database };
async function connect() { const c = new pg.Client(dbConfig); await c.connect(); return c; }
const rootClient = await connect();
const check = (await rootClient.query(`select inet_server_addr() is null as unix_socket,
  current_setting('data_directory') as data_directory,
  exists(select 1 from pg_namespace where nspname in ('auth','storage','deliveryboys_rider_guard')) as existing_schemas,
  exists(select 1 from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p','v','m','S')) as existing_objects`)).rows[0];
if (!check.unix_socket || !withinTemp(await realpath(check.data_directory)) || check.existing_schemas || check.existing_objects) {
  await rootClient.end();
  throw new Error('Refusing to modify anything except an empty database in a disposable local temp cluster.');
}
for (const role of ['anon', 'authenticated', 'service_role']) {
  const found = await rootClient.query('select 1 from pg_roles where rolname=$1', [role]);
  if (!found.rows.length) await rootClient.query(`create role ${role}`);
}
const one = await connect();
const two = await connect();
const monitor = await connect();
const clients = [rootClient, one, two, monitor];
const source = await readFile(`${root}/tests/riderServerGuardMigration.test.mjs`, 'utf8');
const fixture = source.slice(source.indexOf('const ids = {'), source.indexOf("test('one idempotent migration"));
const migration = await readFile(`${root}/supabase/migrations/20261130000300_rider_server_guard.sql`, 'utf8');
const step1 = await readFile(`${root}/supabase/migrations/20261130000200_step1_auth_links.sql`, 'utf8');
const ownerLink = await readFile(`${root}/supabase/drafts/20261202_link_owner.sql`, 'utf8');
const step2Role = await readFile(`${root}/supabase/drafts/20261204_rider_pending_role.sql`, 'utf8');
class LocalPostgresFixture {
  async exec(sql) { return rootClient.query(sql.replace("create role anon; create role authenticated; create role service_role;", "")); }
  async query(sql, values) { return rootClient.query(sql, values); }
  async close() {}
}
const makeFixture = new Function('PGlite', 'migration', 'step1', 'ownerLink', 'step2Role', 'createHash', 'randomUUID', `${fixture}\nreturn { setup, ids, passwordJwt, jwt };`);
const { setup, ids, passwordJwt, jwt } = makeFixture(LocalPostgresFixture, migration, step1, ownerLink, step2Role, createHash, randomUUID);
async function become(c, role, id, claims) {
  await c.query('reset role'); await c.query(`set role ${role}`);
  await c.query("select set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claims',$2,false)", [id, claims]);
}
async function waitUntilBlocked(c, blocker) {
  for (let n = 0; n < 25; n++) {
    const { rows } = await monitor.query('select $1::int = any(pg_blocking_pids($2::int)) as blocked', [blocker.processID, c.processID]);
    if (rows[0].blocked) return;
    await monitor.query('select pg_sleep(0.04)');
  }
  throw new Error('Expected the second PostgreSQL transaction to wait on the first');
}
try {
  // Exercise the *first* install with one writer already active, and another
  // queued after the DDL has reached the snapshot but before its commit.
  await setup({ applyMigration: false });
  const orphanAuth = '12121212-1212-4121-8121-121212121212';
  await rootClient.query("insert into public.users(id,name,role,email,status,availability,auth_user_id) values ('first-orphan','Orphan','rider','orphan@example.test','pending','offline',$1)", [orphanAuth]);
  const firstDdl = await connect(), firstWriter = await connect(), queuedWriter = await connect();
  clients.push(firstDdl, firstWriter, queuedWriter);
  const authTriggers = async () => (await rootClient.query(`select c.relname,t.tgname,t.tgisinternal,t.tgenabled
    from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid=t.tgrelid
    join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='auth' and c.relname in ('users','identities','sessions') order by c.relname,t.tgname`)).rows;
  const triggersBefore = await authTriggers();
  await become(firstWriter, 'anon', '', '{}');
  await firstWriter.query('begin');
  await firstWriter.query("insert into public.users(id,name,role,email,status,availability) values ('first-unlinked','Old','rider','first@example.test','pending','offline')");
  await firstWriter.query("insert into public.users(id,name,role,email) values ('first-manager','Old Manager','manager','support.deliveryboysgh@gmail.com')");
  const installing = firstDdl.query(migration.replace(/\ncommit;\s*$/, ''));
  await waitUntilBlocked(firstDdl, firstWriter);
  await firstWriter.query('commit');
  await installing;
  await become(queuedWriter, 'anon', '', '{}');
  await queuedWriter.query('begin');
  const queuedInsert = queuedWriter.query("insert into public.users(id,name,role,email,status,availability) values ('first-queued','Queued','rider','queued@example.test','pending','offline')").then(() => null, e => e);
  await waitUntilBlocked(queuedWriter, firstDdl);
  await firstDdl.query('commit');
  assert.equal((await queuedInsert)?.code, '42501');
  await queuedWriter.query('rollback');
  assert.deepEqual((await rootClient.query("select app_user_id from deliveryboys_rider_guard.legacy_profile_emails where app_user_id in ('first-manager','first-unlinked') order by app_user_id")).rows,
    [{ app_user_id: 'first-manager' }, { app_user_id: 'first-unlinked' }]);
  assert.equal((await rootClient.query("select count(*)::int n from public.users where id='first-queued'")).rows[0].n, 0);
  assert.deepEqual(await authTriggers(), triggersBefore);
  assert.equal((await rootClient.query("select count(*)::int n from deliveryboys_rider_guard.legacy_profile_emails where app_user_id='first-orphan'")).rows[0].n, 1);
  await rootClient.query("insert into auth.users(id,email,email_confirmed_at) values ($1,'orphan@example.test',now())", [orphanAuth]);
  await become(one, 'authenticated', orphanAuth, passwordJwt('orphan@example.test'));
  await assert.rejects(one.query("select * from public.resolve_delivery_identity('rider')"), e => e.code === '42501');
  assert.equal((await one.query('select public.my_user_id() id')).rows[0].id, null);
  console.log('PASS: first install waits for prior writer and snapshots both unlinked rider and manager');
  console.log('PASS: first install blocks a queued unlinked insert until new guard rejects it');
  console.log('PASS: first install adds no internal or external triggers to Auth tables');
  console.log('PASS: an orphaned Auth UUID is held even if an Auth row later reappears');
  await rootClient.query(migration);
  console.log('PASS: local PostgreSQL reapplies the migration with the original schema fixture');

  // Snapshot and guard triggers are installed in one transaction while DML
  // waits for the DDL table locks; an anonymous insert queued during migration
  // is therefore checked by the new trigger after commit.
  const ddl = await connect(), writer = await connect();
  clients.push(ddl, writer);
  await ddl.query(migration.replace(/\ncommit;\s*$/, ''));
  await become(writer, 'anon', '', '{}');
  await writer.query('begin');
  const duringMigration = writer.query("insert into public.users (id,name,role,email,status,availability) values ('racing-unlinked','Race','rider','race@example.test','pending','offline')").then(() => null, e => e);
  await waitUntilBlocked(writer, ddl);
  await ddl.query('commit');
  const blockedInsert = await duringMigration;
  assert.equal(blockedInsert?.code, '42501');
  await writer.query('rollback');
  assert.equal((await rootClient.query("select count(*)::int n from public.users where id='racing-unlinked'")).rows[0].n, 0);
  console.log('PASS: an anonymous insert racing the transactional migration waits, then is rejected');

  // A writer that started first must finish before the snapshot is made. Its
  // committed unlinked rider and manager are captured by the reapplied hold.
  await become(writer, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
  await writer.query('begin');
  await writer.query("insert into public.users (id,name,role,email,status,availability) values ('before-ddl','Race','rider','before-ddl@example.test','pending','offline')");
  await writer.query("insert into public.users (id,name,role,email) values ('held-manager','Owner','manager','support.deliveryboysgh@gmail.com')");
  const migrating = ddl.query(migration);
  await waitUntilBlocked(ddl, writer);
  await writer.query('commit');
  await migrating;
  assert.deepEqual((await rootClient.query("select app_user_id from deliveryboys_rider_guard.legacy_profile_emails where app_user_id in ('before-ddl','held-manager') order by app_user_id")).rows,
    [{ app_user_id: 'before-ddl' }, { app_user_id: 'held-manager' }]);
  await assert.rejects(rootClient.query("update public.users set auth_user_id=$1 where id='held-manager'", [ids.manager]), e => e.code === '42501');
  await become(one, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
  assert.deepEqual((await one.query('select * from public.my_manager_identity()')).rows, []);
  await assert.rejects(one.query('select * from public.link_auth_user()'), e => e.code === '42501');
  console.log('PASS: a transaction committed before the snapshot is held, including an unlinked manager');

  // The older compatibility RPC must not bypass a same-role duplicate. Use
  // a rolled-back local transaction so no test row remains after this check.
  await one.query('begin');
  await one.query("insert into public.users (id,name,role,email,status,availability) values ('pending-duplicate','Duplicate','rider','pending@example.test','pending','offline')");
  await become(one, 'authenticated', ids.pending, jwt('pending@example.test'));
  await assert.rejects(one.query('select * from public.link_auth_user()'), e => e.code === '42501');
  await one.query('rollback');
  console.log('PASS: older link RPC rejects a same-role duplicate');

  // The same verified login cannot race two customer profile registrations.
  await become(one, 'authenticated', ids.signup, passwordJwt('signup@example.test'));
  await become(two, 'authenticated', ids.signup, passwordJwt('signup@example.test'));
  await one.query('begin'); await two.query('begin');
  const first = await one.query("select id from public.register_direct_customer('First','signup@example.test',null)");
  const duplicate = two.query("select id from public.register_direct_customer('Second','signup@example.test',null)").then(() => null, e => e);
  await waitUntilBlocked(two, one);
  await one.query('commit');
  const duplicateError = await duplicate;
  assert.equal(duplicateError?.code, '23505');
  await two.query('rollback');
  assert.equal((await rootClient.query("select count(*)::int n from public.users where role='customer' and email='signup@example.test'")).rows[0].n, 1);
  assert.equal((await rootClient.query('select count(*)::int n from deliveryboys_rider_guard.profile_bindings where app_user_id=$1', [first.rows[0].id])).rows[0].n, 1);
  console.log('PASS: concurrent password registration serializes; one profile/binding, duplicate rejected');

  // Google retries likewise return the same incomplete pending rider.
  const googleId = '77777777-7777-4777-8777-777777777777';
  await rootClient.query("insert into auth.users(id,email,email_confirmed_at) values ($1,'fresh-google@example.test',now())", [googleId]);
  await rootClient.query("insert into auth.identities(user_id,provider) values ($1,'google')", [googleId]);
  await become(one, 'authenticated', googleId, jwt('fresh-google@example.test'));
  await become(two, 'authenticated', googleId, jwt('fresh-google@example.test'));
  await one.query('begin'); await two.query('begin');
  const g1 = await one.query('select * from public.begin_google_rider_onboarding()');
  const g2Promise = two.query('select * from public.begin_google_rider_onboarding()');
  await waitUntilBlocked(two, one);
  await one.query('commit');
  const g2 = await g2Promise;
  await two.query('commit');
  assert.deepEqual(g1.rows, g2.rows);
  assert.equal(g1.rows[0].needs_onboarding, true);
  assert.deepEqual((await rootClient.query('select role,status,availability from public.users where id=$1', [g1.rows[0].profile_id])).rows[0],
    { role: 'rider', status: 'pending', availability: 'offline' });
  console.log('PASS: concurrent Google onboarding returns one pending/offline rider and one binding');

  // Auth-side creation and Google linking are allowed, but both app entry
  // points still reject the unlinked legacy rider without profile mutation.
  const heldId = '88888888-8888-4888-8888-888888888888';
  await rootClient.query("insert into auth.users(id,email,email_confirmed_at) values ($1,'historical@example.test',now())", [heldId]);
  await rootClient.query("insert into auth.identities(user_id,provider) values ($1,'google')", [heldId]);
  const originalHeld = (await rootClient.query("select * from public.users where id='legacy'")).rows[0];
  await become(one, 'authenticated', heldId, jwt('historical@example.test'));
  await become(two, 'authenticated', heldId, passwordJwt('historical@example.test'));
  const heldAttempts = await Promise.allSettled([
    one.query('select * from public.begin_google_rider_onboarding()'),
    two.query("select * from public.register_direct_rider('R','historical@example.test',null,'car','GH-1',null,null)"),
  ]);
  assert.deepEqual(heldAttempts.map(x => x.status), ['rejected', 'rejected']);
  assert.ok(heldAttempts.every(x => x.reason.code === '42501' && /Account needs review/.test(x.reason.message)));
  assert.deepEqual((await rootClient.query("select * from public.users where id='legacy'")).rows[0], originalHeld);
  assert.equal((await rootClient.query("select count(*)::int n from deliveryboys_rider_guard.profile_bindings where app_user_id='legacy'")).rows[0].n, 0);
  console.log('PASS: concurrent Google and password/signup attempts leave the held rider unchanged');

  // The role-specific rule still permits a separate customer profile.
  const customer = await two.query("select id from public.register_direct_customer('C','historical@example.test',null)");
  assert.notEqual(customer.rows[0].id, 'legacy');
  console.log('PASS: a held rider email does not block a separate customer role');
  await become(one, 'authenticated', heldId, jwt('historical@example.test'));
  assert.equal((await one.query("select profile_id from public.resolve_delivery_identity('customer')")).rows[0].profile_id, customer.rows[0].id);
  assert.equal((await one.query('select user_id from public.link_auth_user()')).rows[0].user_id, customer.rows[0].id);
  await assert.rejects(one.query("select * from public.resolve_delivery_identity('rider')"), e => e.code === '42501');
  console.log('PASS: role-specific resolution opens the linked customer but blocks the held rider');

  // Auth itself remains outside the hold; even after a simulated reset the
  // held rider profile cannot be linked.
  await rootClient.query("update auth.users set encrypted_password='new-hash-after-recovery' where id=$1", [heldId]);
  await become(two, 'authenticated', heldId, passwordJwt('historical@example.test'));
  await assert.rejects(two.query("select * from public.resolve_delivery_identity('rider')"), e => e.code === '42501');
  console.log('PASS: a simulated Auth password reset does not release the held rider binding');

  const pool = await Promise.all(Array.from({length: 20}, () => connect()));
  clients.push(...pool);
  await Promise.all(pool.map(c => become(c, 'service_role', '', '{}')));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const args = (email, device, ip) => [randomUUID(), email, digest('email:' + email.toLowerCase()), digest('device:' + device), digest('ip:' + ip)];
  const start = (c, values) => c.query("select * from public.password_signin_guard('begin',$1,$2,$3,$4,$5)", values).then(r => r.rows[0]);
  const emailRuns = await Promise.all(Array.from({length: 20}, (_, i) => start(pool[i], args('race@example.test', `email-device-${i}`, `email-ip-${i}`))));
  assert.equal(emailRuns.filter(x => x.allowed).length, 10);
  assert.ok(emailRuns.every(x => x.google_only === false));
  assert.equal((await rootClient.query("select attempts from deliveryboys_rider_guard.password_signin_limits where kind='email' and key_hash=$1", [digest('email:race@example.test')])).rows[0].attempts, 20);
  console.log('PASS: 20 concurrent requests for one email admit exactly 10 and never disclose at reservation');

  async function waves(count, make) {
    const results = [];
    for (let offset = 0; offset < count; offset += pool.length) {
      const size = Math.min(pool.length, count - offset);
      results.push(...await Promise.all(Array.from({length: size}, (_, i) => start(pool[i], make(offset + i)))));
    }
    return results;
  }
  const deviceRuns = await waves(40, i => args(`device-${i}@example.test`, 'same-device', `device-ip-${i}`));
  assert.equal(deviceRuns.filter(x => x.allowed).length, 30);
  console.log('PASS: 40 requests in parallel waves on one device admit exactly 30');

  const ipRuns = await waves(110, i => args(`network-${i}@example.test`, `network-device-${i}`, 'same-network'));
  assert.equal(ipRuns.filter(x => x.allowed).length, 100);
  console.log('PASS: 110 requests in parallel waves from one network admit exactly 100');

  const pendingAttempt = args('fresh-google@example.test', 'replay-device', 'replay-ip');
  assert.deepEqual(await start(pool[0], pendingAttempt), {allowed:true, google_only:false});
  const finishQuery = c => c.query("select * from public.password_signin_guard('failed',$1,$2,$3,$4,$5)", pendingAttempt).then(r => r.rows[0]);
  const finishes = await Promise.all([finishQuery(pool[0]), finishQuery(pool[1])]);
  assert.equal(finishes.filter(x => x.allowed && x.google_only).length, 1);
  assert.equal(finishes.filter(x => !x.allowed && !x.google_only).length, 1);
  console.log('PASS: concurrent failure completions consume a reservation once');

  const changed = args('fresh-google@example.test', 'changed-device', 'changed-ip');
  assert.equal((await start(pool[0], changed)).allowed, true);
  await rootClient.query("update auth.users set encrypted_password='newly-added-hash' where id=$1", [googleId]);
  assert.deepEqual((await pool[0].query("select * from public.password_signin_guard('failed',$1,$2,$3,$4,$5)", changed)).rows[0], {allowed:true, google_only:false});
  await become(one, 'anon', '', '{}');
  await assert.rejects(one.query("select * from public.password_signin_guard('begin',$1,$2,$3,$4,$5)", changed), e => e.code === '42501');
  console.log('PASS: the post-failure check sees current password state and anonymous RPC access is denied');

  const expired = args('expired@example.test', 'expired-device', 'expired-ip');
  assert.equal((await start(pool[0], expired)).allowed, true);
  await rootClient.query("update deliveryboys_rider_guard.password_signin_attempts set expires_at=now()-interval '1 minute' where attempt_id=$1", [expired[0]]);
  const cleanup = args('cleanup@example.test', 'cleanup-device', 'cleanup-ip');
  cleanup[0] = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
  assert.equal((await start(pool[0], cleanup)).allowed, true);
  assert.equal((await rootClient.query('select count(*)::int n from deliveryboys_rider_guard.password_signin_attempts where attempt_id=$1', [expired[0]])).rows[0].n, 0);
  console.log('PASS: probabilistic cleanup is reachable for a version-four UUID and removes expired reservations');
} finally {
  await Promise.all(clients.map(c => c.end()));
}
