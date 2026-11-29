import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migration = await readFile(new URL('../supabase/migrations/20261130000300_rider_server_guard.sql', import.meta.url), 'utf8');
const step1 = await readFile(new URL('../supabase/migrations/20261130000200_step1_auth_links.sql', import.meta.url), 'utf8');
const ownerLink = await readFile(new URL('../supabase/drafts/20261202_link_owner.sql', import.meta.url), 'utf8');
const step2Role = await readFile(new URL('../supabase/drafts/20261204_rider_pending_role.sql', import.meta.url), 'utf8');
const ids = {
  manager: '11111111-1111-4111-8111-111111111111', pending: '22222222-2222-4222-8222-222222222222',
  approved: '33333333-3333-4333-8333-333333333333', other: '44444444-4444-4444-8444-444444444444',
  signup: '55555555-5555-4555-8555-555555555555', unconfirmed: '66666666-6666-4666-8666-666666666666',
};
const orders = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
const jwt = email => JSON.stringify({ email, app_metadata: { provider: 'google' }, amr: [{ method: 'oauth' }] });

async function as(db, role, id = '', claims = '{}') {
  await db.exec(`reset role; set role ${role}; select set_config('request.jwt.claim.sub', '${id}', false); select set_config('request.jwt.claims', '${claims}', false);`);
}

async function setup({ applyMigration = true } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create schema storage;
    create table storage.buckets(id text primary key, name text not null, public boolean default false,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner_id text,
      metadata jsonb, created_at timestamptz default clock_timestamp(), archived_at timestamptz,
      is_delete_marker boolean not null default false, unique(bucket_id,name));
    grant usage on schema storage to anon, authenticated, service_role;
    grant select,insert,update,delete on storage.objects, storage.buckets to anon, authenticated, service_role;
    alter table storage.objects enable row level security;
    alter table storage.buckets enable row level security;
    -- Model dangerous pre-existing wildcards: restrictive policies must
    -- isolate only the verification bucket without disturbing others.
    create policy storage_wildcard on storage.objects for all to public using (true) with check (true);
    create policy buckets_wildcard on storage.buckets for all to public using (true) with check (true);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb$$;
    grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz, raw_user_meta_data jsonb default '{}');
    create table auth.identities(user_id uuid, provider text);
    create table public.users(id text primary key, role text not null, name text not null, email text, phone text,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(), verified boolean not null default true,
      status text, availability text, vehicle_type text, vehicle_plate text, total_deliveries integer default 0, rating numeric default 0,
      earnings numeric default 0, national_id_url text, photo_url text, approved_by text);
    create table public.orders(id uuid primary key, customer_id text, rider_id text, rider_name text, status text,
      pickup jsonb, updated_at timestamptz default now());
    grant select, insert, update, delete on public.users, public.orders to anon, authenticated, service_role;
    alter table public.users enable row level security; alter table public.orders enable row level security;
    create policy users_all on public.users for all to public using (true) with check (true);
    create policy orders_all on public.orders for all to public using (true) with check (true);
    insert into auth.users(id,email,email_confirmed_at) values
      ('${ids.manager}','support.deliveryboysgh@gmail.com',now()), ('${ids.pending}','pending@example.test',now()),
      ('${ids.approved}','approved@example.test',now()), ('${ids.other}','other@example.test',now()),
      ('${ids.signup}','signup@example.test',now()), ('${ids.unconfirmed}','unconfirmed@example.test',null);
    insert into auth.identities(user_id,provider) select id,'google' from auth.users;
    insert into public.users(id,role,name,email,verified,status,availability,created_at) values
      ('pending','rider','Pending Rider','pending@example.test',true,'pending','offline','2020-01-01'),
      ('approved','rider','Approved Rider','approved@example.test',true,'approved','online','2020-01-01'),
      ('other','rider','Other Rider','other@example.test',true,'approved','offline','2020-01-01'),
      ('legacy','rider','Historical Rider','historical@example.test',true,'pending','online','2020-01-01'),
      ('customer','customer','Customer','customer@example.test',true,null,null,'2020-01-01');
    insert into public.orders(id,customer_id,status,pickup) values
      ('${orders[0]}','customer','pending','{"address":"A"}'),
      ('${orders[1]}','customer','pending','{"address":"B"}'),
      ('${orders[2]}','customer','pending','{"address":"C"}');
  `);
  await db.exec(step1);
  await db.exec(ownerLink);
  await db.exec(step2Role);
  // Model the observed step-2 grant before replacement.
  await db.exec('revoke all on function public.submit_step2_rider_application(text,text) from public, anon; grant execute on function public.submit_step2_rider_application(text,text) to authenticated');
  if (applyMigration) {
    await db.exec(migration);
    // The migration can be applied twice without dropping or recreating data or policies.
    await db.exec(migration);
  }
  return db;
}

test('one idempotent migration guards role, approval, inserts and unapproved availability without changing policies or historical rows', async () => {
  const db = await setup();
  try {
    await as(db, 'anon');
    await assert.rejects(db.query("insert into public.users(id,role,name,status,availability,verified) values('bad','rider','Bad','approved','online',true)"), /server registration/);
    for (const patch of ["role='manager'", "status='approved'", 'verified=false', "approved_by='spoofed'"]) {
      await assert.rejects(db.query(`update public.users set ${patch} where id='pending'`), /manager/);
    }
    for (const value of ['online', 'busy']) {
      await assert.rejects(db.query(`update public.users set availability='${value}' where id='pending'`), /approval required/);
    }
    await assert.rejects(db.query("update public.users set onboarding_completed=false where id='pending'"), /server operation/);
    // Existing invalid rows are not silently changed or locked out of unrelated edits.
    await db.query("update public.users set name='Historical Rider Edited' where id='legacy'");
    assert.equal((await db.query("select availability from public.users where id='legacy'")).rows[0].availability, 'online');
    await assert.rejects(db.query("update public.users set availability='busy' where id='legacy'"), /approval required/);

    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    await as(db, 'service_role');
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await db.query("update public.users set status='approved' where id='pending'");
    await db.query("update public.users set status='suspended', availability='offline' where id='pending'");
    await assert.rejects(db.query("update public.users set availability='online' where id='pending'"), /approval required/);
    await assert.rejects(db.query("update public.users set status='suspended' where id='approved'"), /approval required/);
    await db.query("update public.users set status='suspended', availability='offline' where id='approved'");
    const policies = (await db.query("select policyname from pg_policies where schemaname='public' order by policyname")).rows.map(r => r.policyname);
    assert.deepEqual(policies, ['orders_all', 'users_all']);
    assert.equal((await db.query("select count(*)::int n from public.users where id in ('legacy','pending','approved','other','customer')")).rows[0].n, 5);
  } finally { await db.close(); }
});

test('the preserved step-2 function alone can change its linked customer into a pending, offline rider', async () => {
  const db = await setup();
  try {
    const customerAuthId = '77777777-7777-4777-8777-777777777777';
    await db.exec(`insert into auth.users(id,email,email_confirmed_at) values ('${customerAuthId}','customer@example.test',now());
      update public.users set auth_user_id='${customerAuthId}' where id='customer';
      create function public.fake_step2_transition() returns void language sql security definer as $$
        update public.users set role='rider',status='pending',availability='offline' where auth_user_id=auth.uid();
      $$; grant execute on function public.fake_step2_transition() to authenticated;`);
    await as(db, 'authenticated', customerAuthId, jwt('customer@example.test'));
    await assert.rejects(db.query("update public.users set role='rider',status='pending' where id='customer'"), /manager/);
    // Even another definer function with the same owner cannot forge the
    // private transaction-scoped step-2 context.
    await assert.rejects(db.query('select public.fake_step2_transition()'), /manager/);
    await assert.rejects(db.query("select public.submit_step2_rider_application('spaceship','ABC')"), /vehicle/);
    assert.equal((await db.query("select public.submit_step2_rider_application('car',' ABC ') as status")).rows[0].status, 'pending');
    assert.deepEqual((await db.query("select role,status,availability,vehicle_type,vehicle_plate from public.users where id='customer'")).rows[0],
      { role: 'rider', status: 'pending', availability: 'offline', vehicle_type: 'car', vehicle_plate: 'ABC' });
    assert.equal((await db.query("select public.submit_step2_rider_application('van','NEW') as status")).rows[0].status, 'pending');
    await assert.rejects(db.query("update public.users set status='approved' where id='customer'"), /manager/);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await db.query("update public.users set status='approved' where id='customer'");
    await as(db, 'authenticated', customerAuthId, jwt('customer@example.test'));
    await assert.rejects(db.query("select public.submit_step2_rider_application('car','ABC')"), /cannot submit/);
    assert.equal((await db.query("select status from public.users where id='customer'")).rows[0].status, 'approved');
    await as(db, 'authenticated', ids.approved, jwt('approved@example.test'));
    // An unlinked account cannot apply on someone else's behalf.
    await assert.rejects(db.query("select public.submit_step2_rider_application('car','ABC')"), /Linked profile/);
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int n from deliveryboys_rider_guard.transition_context')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('documented rollback quarantines retained private evidence and can be safely reapplied', async () => {
  const db = await setup();
  try {
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await db.query('select * from public.begin_google_rider_onboarding()');
    const paths = await uploadPair(db, ids.pending, 99);
    await submitProof(db, 'pending', paths);
    await db.exec('reset role');
    const rollback = await readFile(new URL('../docs/rollback.md', import.meta.url), 'utf8');
    const section = rollback.split('## PR #8 rider server guard rollback (not applied)')[1];
    const sql = section?.match(/```sql\n([\s\S]*?)```/)?.[1];
    assert.ok(sql);
    await db.exec(sql);
    const restored = (await db.query("select pg_get_functiondef('public.submit_step2_rider_application(text,text)'::regprocedure) as definition, has_function_privilege('authenticated','public.submit_step2_rider_application(text,text)','execute') as auth_grant, has_function_privilege('anon','public.submit_step2_rider_application(text,text)','execute') as anon_grant")).rows[0];
    assert.match(restored.definition, /update public\.users u set role='rider', status='pending', vehicle_type=/);
    assert.equal(restored.auth_grant, true); assert.equal(restored.anon_grant, false);
    assert.equal((await db.query('select count(*)::int n from deliveryboys_rider_guard.verification_submissions')).rows[0].n, 1);
    assert.equal((await db.query("select public from storage.buckets where id='rider-verification'")).rows[0].public, false);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 0);
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /does not exist/);
    await as(db, 'anon');
    assert.equal((await db.query("select public.rider_public_profile_photo('pending') as photo")).rows[0].photo, profilePhoto);
    assert.equal((await db.query("update storage.buckets set public=true where id='rider-verification' returning id")).rows.length, 0);
    assert.equal((await db.query('select count(*)::int n from public.users')).rows[0].n, 5);
    assert.equal((await db.query('select count(*)::int n from public.orders')).rows[0].n, 3);
    assert.equal((await db.query("select count(*)::int n from pg_policies where schemaname='public'")).rows[0].n, 2);
    // Rollback intentionally re-exposes the insecure pre-existing update policy.
    await db.query("update public.users set status='approved' where id='pending'");
    await db.exec('reset role');
    await db.exec(migration);
    await as(db, 'anon');
    await assert.rejects(db.query("update public.users set role='manager' where id='pending'"), /manager/);
    assert.equal((await db.query("select count(*)::int n from pg_policies where schemaname='public'")).rows[0].n, 2);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: paths.national, selfie_path: paths.selfie });
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 2);
  } finally { await db.close(); }
});

test('direct server registration sets fixed roles and rejects duplicate or support contacts', async () => {
  const db = await setup();
  try {
    await as(db, 'anon');
    const direct = (await db.query("select id,role,email,verified from public.register_direct_customer(' Ada ','ADA@example.test',null)")).rows[0];
    assert.equal(direct.role, 'customer'); assert.equal(direct.email, 'ada@example.test'); assert.equal(direct.verified, false);
    const directRider = (await db.query("select role,status,availability from public.register_direct_rider('Rider','rider@example.test',null,'car','AA-1',null,null)")).rows[0];
    assert.deepEqual(directRider, { role: 'rider', status: 'pending', availability: 'offline' });
    await assert.rejects(db.query("select * from public.register_direct_customer('Again','ada@example.test',null)"), /already exists/);
    await assert.rejects(db.query("select * from public.register_direct_customer('Owner','support.deliveryboysgh@gmail.com',null)"), /Manager email/);
    await assert.rejects(db.query("select * from public.begin_google_customer_onboarding()"), /permission denied/);
    await assert.rejects(db.query("select * from deliveryboys_rider_guard.register_profile('manager','Bad','x@example.test',null,null,null,null,null)"), /permission denied/);
  } finally { await db.close(); }
});

test('verified Google creates one incomplete customer or pending rider before onboarding and completes only through the server', async () => {
  const db = await setup();
  try {
    await as(db, 'anon');
    await assert.rejects(db.query('select * from public.begin_google_customer_onboarding()'), /permission denied/);
    await as(db, 'authenticated', ids.unconfirmed, jwt('unconfirmed@example.test'));
    await assert.rejects(db.query('select * from public.begin_google_customer_onboarding()'), /Verified Google email/);
    await as(db, 'authenticated', ids.other, JSON.stringify({ email: 'other@example.test', app_metadata: { provider: 'google' }, amr: [{ method: 'password' }] }));
    await assert.rejects(db.query('select * from public.begin_google_customer_onboarding()'), /Verified Google sign-in/);
    await db.exec(`reset role; delete from auth.identities where user_id='${ids.other}'`);
    await as(db, 'authenticated', ids.other, jwt('other@example.test'));
    await assert.rejects(db.query('select * from public.begin_google_customer_onboarding()'), /Verified Google sign-in/);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await db.query("insert into public.users(id,role,name,email) values ('manager','manager','Owner','support.deliveryboysgh@gmail.com')");
    await assert.rejects(db.query('select * from public.begin_google_customer_onboarding()'), /Manager email/);
    await assert.rejects(db.query('select * from public.begin_google_rider_onboarding()'), /Manager email/);
    assert.equal((await db.query("select count(*)::int n from public.users where lower(email)='support.deliveryboysgh@gmail.com' and role='customer'")).rows[0].n, 0);
    // An already-existing customer is allowed; the new flow still creates none.
    await db.query("insert into public.users(id,role,name,email) values ('support-customer','customer','Owner customer','support.deliveryboysgh@gmail.com')");
    assert.deepEqual((await db.query('select * from public.begin_google_customer_onboarding()')).rows[0], { profile_id: 'support-customer', needs_onboarding: false });
    await db.query("insert into public.users(id,role,name,email,status,availability,created_at) values ('pending-duplicate','rider','Duplicate','pending@example.test','pending','offline','2021-01-01')");

    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    assert.deepEqual((await db.query('select * from public.begin_google_rider_onboarding()')).rows[0], { profile_id: 'pending', needs_onboarding: false });
    await as(db, 'authenticated', ids.signup, jwt('signup@example.test'));
    assert.equal((await db.query("select count(*)::int n from public.users where email='signup@example.test'")).rows[0].n, 0);
    const started = (await db.query('select * from public.begin_google_customer_onboarding()')).rows[0];
    assert.equal(started.needs_onboarding, true);
    const newCustomer = (await db.query('select role,email,verified,onboarding_completed from public.users where id=$1', [started.profile_id])).rows[0];
    assert.deepEqual(newCustomer, { role: 'customer', email: 'signup@example.test', verified: true, onboarding_completed: false });
    assert.deepEqual((await db.query('select * from public.begin_google_customer_onboarding()')).rows[0], started);
    await assert.rejects(db.query('update public.users set onboarding_completed=true where id=$1', [started.profile_id]), /server operation/);
    await assert.rejects(db.query("insert into deliveryboys_rider_guard.transition_context values (1,1,'55555555-5555-4555-8555-555555555555','x','google_onboarding')"), /permission denied/);
    await as(db, 'anon');
    await db.query("select * from public.register_direct_customer('Other','contact@example.test','+233')");
    await as(db, 'authenticated', ids.signup, jwt('signup@example.test'));
    await assert.rejects(db.query("select * from public.complete_google_customer_onboarding('Ada','+233')"), /already exists/);
    assert.equal((await db.query('select onboarding_completed from public.users where id=$1', [started.profile_id])).rows[0].onboarding_completed, false);
    const completed = (await db.query("select id,role,name,phone,onboarding_completed from public.complete_google_customer_onboarding('  Ada  ','+2339')")).rows[0];
    assert.deepEqual(completed, { id: started.profile_id, role: 'customer', name: 'Ada', phone: '+2339', onboarding_completed: true });
    assert.deepEqual((await db.query('select * from public.begin_google_customer_onboarding()')).rows[0], { profile_id: started.profile_id, needs_onboarding: false });

    const startedRider = (await db.query('select * from public.begin_google_rider_onboarding()')).rows[0];
    assert.equal(startedRider.needs_onboarding, true);
    assert.deepEqual((await db.query('select role,status,availability,onboarding_completed from public.users where id=$1', [startedRider.profile_id])).rows[0],
      { role: 'rider', status: 'pending', availability: 'offline', onboarding_completed: false });
    await assert.rejects(db.query("select * from public.complete_google_rider_onboarding('Name',null,'car','',null,null)"), /vehicle/);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await assert.rejects(db.query('update public.users set status=$1 where id=$2', ['approved', startedRider.profile_id]), /complete onboarding/);
    await as(db, 'authenticated', ids.approved, jwt('approved@example.test'));
    await assert.rejects(db.query("select * from public.complete_google_rider_onboarding('Wrong',null,'car','GH-2',null,null)"), /Matching Google onboarding/);
    await as(db, 'authenticated', ids.signup, jwt('signup@example.test'));
    const completedRider = (await db.query("select role,status,availability,onboarding_completed,vehicle_plate,national_id_url from public.complete_google_rider_onboarding('Rider',null,'car',' GH-1 ','id-url',null)")).rows[0];
    assert.deepEqual(completedRider, { role: 'rider', status: 'pending', availability: 'offline', onboarding_completed: true, vehicle_plate: 'GH-1', national_id_url: 'id-url' });
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int n from deliveryboys_rider_guard.transition_context')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('only the server acceptance operation assigns an approved online verified rider to an unassigned pending order', async () => {
  const db = await setup();
  try {
    await as(db, 'anon');
    await assert.rejects(db.query(`select public.accept_delivery_order('${orders[0]}')`), /permission denied/);
    await assert.rejects(db.query(`update public.orders set rider_id='approved',status='accepted' where id='${orders[0]}'`), /server order acceptance/);
    await assert.rejects(db.query(`update public.orders set rider_id='approved' where id='${orders[0]}'`), /server order acceptance/);
    await assert.rejects(db.query(`update public.orders set rider_name='Spoofed' where id='${orders[0]}'`), /server order acceptance/);
    await assert.rejects(db.query(`update public.orders set status='accepted' where id='${orders[0]}'`), /server order acceptance/);
    await assert.rejects(db.query(`update public.orders set status='picked_up' where id='${orders[0]}'`), /server order acceptance/);
    await assert.rejects(db.query(`insert into public.orders(id,rider_id,status) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','approved','accepted')`), /server order acceptance/);
    await assert.rejects(db.query(`insert into public.orders(id,status) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','accepted')`), /server order acceptance/);
    await assert.rejects(db.query(`insert into public.orders(id,status,rider_name) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','pending','Spoofed')`), /server order acceptance/);
    await assert.rejects(db.query(`insert into public.orders(id,status,rider_id) values ('${orders[0]}','accepted','approved') on conflict(id) do update set status=excluded.status,rider_id=excluded.rider_id`), /server order acceptance/);
    await as(db, 'service_role');
    await assert.rejects(db.query(`update public.orders set rider_id='approved',status='accepted' where id='${orders[0]}'`), /server order acceptance/);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await assert.rejects(db.query(`select public.accept_delivery_order('${orders[0]}')`), /approval required/);
    await as(db, 'authenticated', ids.other, jwt('other@example.test'));
    await assert.rejects(db.query(`select public.accept_delivery_order('${orders[0]}')`), /must be online/);
    await as(db, 'authenticated', ids.unconfirmed, jwt('unconfirmed@example.test'));
    await assert.rejects(db.query(`select public.accept_delivery_order('${orders[0]}')`), /Verified sign-in/);
    await as(db, 'authenticated', ids.approved, jwt('approved@example.test'));
    const row = (await db.query(`select * from public.accept_delivery_order('${orders[0]}')`)).rows[0];
    assert.equal(row.rider_id, 'approved'); assert.equal(row.rider_name, 'Approved Rider'); assert.equal(row.status, 'accepted');
    assert.equal(row.pickup.address, 'A'); assert.equal(typeof row.pickup.acceptedAt, 'number');
    await assert.rejects(db.query(`select public.accept_delivery_order('${orders[0]}')`), /no longer available/);
    // A delayed creation upsert must not erase a server-confirmed assignment.
    await as(db, 'anon');
    await assert.rejects(db.query(`insert into public.orders(id,status,rider_id,rider_name) values ('${orders[0]}','pending',null,null)
      on conflict(id) do update set status=excluded.status,rider_id=excluded.rider_id,rider_name=excluded.rider_name`), /server order acceptance/);
    assert.deepEqual((await db.query(`select rider_id,rider_name,status from public.orders where id='${orders[0]}'`)).rows[0],
      { rider_id: 'approved', rider_name: 'Approved Rider', status: 'accepted' });
    // Existing assignments may progress, but cannot be reassigned through direct writes.
    await as(db, 'authenticated', ids.approved, jwt('approved@example.test'));
    await db.query(`update public.orders set status='picked_up' where id='${orders[0]}'`);
    await assert.rejects(db.query(`update public.orders set rider_id='other' where id='${orders[0]}'`), /server order acceptance/);
    // Explicitly document a remaining public-policy bypass: other fields remain writable.
    await as(db, 'anon');
    await db.query(`update public.orders set status='cancelled' where id='${orders[1]}'`);
    assert.equal((await db.query(`select status from public.orders where id='${orders[1]}'`)).rows[0].status, 'cancelled');
  } finally { await db.close(); }
});

const batch = number => `aaaaaaaa-aaaa-4aaa-8aaa-${String(number).padStart(12, '0')}`;
const proofPaths = (authId, number) => ({
  national: `${authId}/${batch(number)}/national-id.jpg`,
  selfie: `${authId}/${batch(number)}/selfie.png`,
});
// Small JPEG-shaped byte sequence: PostgreSQL checks framing/size only, not
// whether an image depicts a real person or genuine identity document.
const profilePhoto = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64')}`;
async function uploadPair(db, authId, number, etags = [`id-${number}`, `selfie-${number}`]) {
  const paths = proofPaths(authId, number);
  for (const [path, mimetype, etag] of [[paths.national, 'image/jpeg', etags[0]], [paths.selfie, 'image/png', etags[1]]]) {
    await db.query('insert into storage.objects(bucket_id,name,owner_id,metadata) values($1,$2,$3,$4::jsonb)',
      ['rider-verification', path, authId, JSON.stringify({ mimetype, size: 1000, eTag: etag })]);
  }
  return paths;
}
async function submitProof(db, riderId, paths, photo = profilePhoto) {
  return (await db.query('select id,role,status,availability,verified,national_id_url,selfie_url,photo_url from public.submit_rider_verification($1,$2,$3,$4)',
    [riderId, paths.national, paths.selfie, photo])).rows[0];
}

test('private bucket is isolated even against a wildcard policy, and verified ownership is required', async () => {
  const db = await setup();
  try {
    const bucket = (await db.query("select public,file_size_limit,allowed_mime_types from storage.buckets where id='rider-verification'")).rows[0];
    assert.deepEqual(bucket, { public: false, file_size_limit: 10485760, allowed_mime_types: ['image/jpeg','image/png','image/webp'] });
    await db.exec("insert into storage.objects(bucket_id,name,owner_id,metadata) values('other-bucket','unrelated','nobody','{}')");
    await as(db, 'anon');
    assert.equal((await db.query('select count(*)::int n from storage.objects')).rows[0].n, 1); // unrelated policy unchanged
    assert.equal((await db.query("update storage.buckets set public=true where id='rider-verification' returning id")).rows.length, 0);
    assert.equal((await db.query("delete from storage.buckets where id='rider-verification' returning id")).rows.length, 0);
    await db.query("insert into storage.buckets(id,name,public) values ('ordinary','ordinary',true)");
    await assert.rejects(db.query("update storage.buckets set id='rider-verification',name='rider-verification' where id='ordinary'"), /row-level security/);
    await db.query("update storage.buckets set public=false where id='ordinary'");
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /permission denied/);
    await assert.rejects(db.query("select public.prepare_rider_verification('pending')"), /permission denied/);
    await assert.rejects(db.query("update public.users set selfie_url='public-secret' where id='pending'"), /stored privately/);

    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    // An unlinked legacy rider must first complete the server Google begin flow.
    await assert.rejects(db.query("select public.prepare_rider_verification('pending')"), /Verified rider/);
    assert.deepEqual((await db.query('select * from public.begin_google_rider_onboarding()')).rows[0], { profile_id: 'pending', needs_onboarding: false });
    assert.equal((await db.query("select public.prepare_rider_verification('pending') as auth_id")).rows[0].auth_id, ids.pending);
    await assert.rejects(db.query("select public.prepare_rider_verification('other')"), /Verified rider/);
    const wrongPrefix = proofPaths(ids.other, 1).national;
    await assert.rejects(db.query("insert into storage.objects(bucket_id,name,owner_id,metadata) values('rider-verification',$1,$2,'{}')", [wrongPrefix, ids.pending]), /row-level security/);
    await assert.rejects(db.query("insert into storage.objects(bucket_id,name,owner_id,metadata) values('rider-verification',$1,$2,'{}')", [proofPaths(ids.pending, 1).national, ids.other]), /row-level security/);
    const paths = await uploadPair(db, ids.pending, 1);
    // The owner may read their own uploads but cannot alter or delete even an
    // unsubmitted object; cleanup must be handled by a trusted worker.
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 2);
    assert.equal((await db.query("update storage.objects set metadata='{}' where bucket_id='rider-verification' returning id")).rows.length, 0);
    assert.equal((await db.query("delete from storage.objects where bucket_id='rider-verification' returning id")).rows.length, 0);
    await assert.rejects(db.query('select * from deliveryboys_rider_guard.verification_submissions'), /permission denied/);
    await as(db, 'authenticated', ids.unconfirmed, jwt('unconfirmed@example.test'));
    await assert.rejects(db.query("select public.prepare_rider_verification('pending')"), /Verified rider/);
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /Verified rider or manager/);
    await as(db, 'authenticated', ids.other, jwt('other@example.test'));
    await db.query('select * from public.begin_google_rider_onboarding()');
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 0);
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /Verified rider or manager/);
    await assert.rejects(submitProof(db, 'pending', paths), /Verified rider/);
    await as(db, 'anon');
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 0);
  } finally { await db.close(); }
});

test('fresh caller-owned proof alone resets a rejected or approved rider to pending/offline without leaking evidence', async () => {
  const db = await setup();
  try {
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await db.query('select * from public.begin_google_rider_onboarding()');
    const first = await uploadPair(db, ids.pending, 10);
    const stagedBeforeFirstSubmission = await uploadPair(db, ids.pending, 14);
    const saved = await submitProof(db, 'pending', first);
    assert.equal(saved.status, 'pending'); assert.equal(saved.availability, 'offline'); assert.equal(saved.verified, true);
    // An identical retry after a lost response is read-only and does not create
    // another submission or reset a later manager decision.
    assert.deepEqual(await submitProof(db, 'pending', first), saved);
    assert.equal(saved.national_id_url, null); assert.equal(saved.selfie_url, null);
    assert.match(saved.photo_url, /^rider-profile-photo:v1:/);
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: first.national, selfie_path: first.selfie });
    await as(db, 'anon');
    const publicRow = (await db.query("select * from public.users where id='pending'")).rows[0];
    assert.equal(publicRow.selfie_url, null); assert.equal(publicRow.national_id_url, null);
    assert.ok(!JSON.stringify(publicRow).includes(first.selfie));
    assert.equal((await db.query("select public.rider_public_profile_photo('pending') as photo")).rows[0].photo, profilePhoto);
    await assert.rejects(db.query("update public.users set photo_url='https://fake.test/photo' where id='pending'"), /server submission/);
    await assert.rejects(db.query("update public.users set national_id_url='https://fake.test/id' where id='pending'"), /server submission/);
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /permission denied/);

    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: first.national, selfie_path: first.selfie });
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 2);
    await assert.rejects(db.query("update public.users set selfie_url='leaked' where id='pending'"), /stored privately/);
    await db.query("update public.users set status='rejected',availability='offline' where id='pending'");
    await db.exec(`reset role; create function public.fake_verification_reset() returns void language sql security definer as $$
      update public.users set status='pending',availability='offline' where id='pending';
    $$; grant execute on function public.fake_verification_reset() to authenticated;`);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await assert.rejects(db.query("update public.users set status='pending',availability='offline' where id='pending'"), /manager/);
    await assert.rejects(db.query('select public.fake_verification_reset()'), /manager/);
    await assert.rejects(submitProof(db, 'pending', first), /New verification images/);
    await assert.rejects(submitProof(db, 'pending', stagedBeforeFirstSubmission), /New verification images/);
    const replay = await uploadPair(db, ids.pending, 11, ['id-10', 'selfie-11']);
    await assert.rejects(submitProof(db, 'pending', replay), /New verification images/);
    const replacement = await uploadPair(db, ids.pending, 12);
    await assert.rejects(submitProof(db, 'pending', replacement, 'data:image/jpeg;base64,ZmFrZQ=='), /valid profile photo/);
    assert.equal((await db.query("select status from public.users where id='pending'")).rows[0].status, 'rejected');
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: first.national, selfie_path: first.selfie });
    const replaced = await submitProof(db, 'pending', replacement);
    assert.equal(replaced.status, 'pending'); assert.equal(replaced.availability, 'offline');
    assert.notEqual(replaced.photo_url, saved.photo_url);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: replacement.national, selfie_path: replacement.selfie });
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 2); // only current for manager
    assert.equal((await db.query("update public.users set status='approved' where id='pending' and photo_url=$1 returning id", [saved.photo_url])).rows.length, 0);
    assert.equal((await db.query("update public.users set status='approved' where id='pending' and photo_url is null returning id")).rows.length, 0);
    await db.query("update public.users set status='approved',availability='online' where id='pending'");
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    const third = await uploadPair(db, ids.pending, 13);
    const resubmitted = await submitProof(db, 'pending', third);
    assert.equal(resubmitted.status, 'pending'); assert.equal(resubmitted.availability, 'offline');
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int n from deliveryboys_rider_guard.verification_submissions')).rows[0].n, 3);
    assert.equal((await db.query('select count(*)::int n from deliveryboys_rider_guard.transition_context')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('private review requires a verified manager, rejects malformed metadata and resists public email edits after binding', async () => {
  const db = await setup();
  try {
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await db.query('select * from public.begin_google_rider_onboarding()');
    const paths = await uploadPair(db, ids.pending, 20);
    await db.exec('reset role');
    await db.query("update storage.objects set metadata = jsonb_build_object('size',1000,'eTag','id-20') where name=$1", [paths.national]);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await assert.rejects(submitProof(db, 'pending', paths), /metadata/);
    await db.exec('reset role');
    await db.query("update storage.objects set metadata = jsonb_build_object('size',1000,'eTag','id-20','mimetype','image/jpeg') where name=$1", [paths.national]);
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    await submitProof(db, 'pending', paths);
    await as(db, 'authenticated', ids.manager, JSON.stringify({ email: 'support.deliveryboysgh@gmail.com', app_metadata: { provider: 'email' }, amr: [{ method: 'password' }] }));
    assert.deepEqual((await db.query("select * from public.rider_verification_documents('pending')")).rows[0], { national_id_path: paths.national, selfie_path: paths.selfie });
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 2);
    await as(db, 'authenticated', ids.manager, JSON.stringify({ email: 'support.deliveryboysgh@gmail.com', app_metadata: { provider: 'google' }, amr: [{ method: 'otp' }] }));
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /Verified rider or manager/);
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 0);
    const attacker = '88888888-8888-4888-8888-888888888888';
    await db.exec(`reset role; insert into auth.users(id,email,email_confirmed_at) values ('${attacker}','attacker@example.test',now()); insert into auth.identities(user_id,provider) values ('${attacker}','google');`);
    await as(db, 'anon');
    await db.query("update public.users set email='attacker@example.test' where id='pending'"); // existing permissive policy
    await as(db, 'authenticated', attacker, jwt('attacker@example.test'));
    await assert.rejects(db.query('select * from public.begin_google_rider_onboarding()'), /Account needs review/);
    await assert.rejects(db.query("select public.prepare_rider_verification('pending')"), /Verified rider/);
    await assert.rejects(db.query("select * from public.rider_verification_documents('pending')"), /Verified rider or manager/);
    assert.equal((await db.query("select count(*)::int n from storage.objects where bucket_id='rider-verification'")).rows[0].n, 0);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await db.query("update public.users set status='suspended',availability='offline' where id='pending'");
    await as(db, 'authenticated', ids.pending, jwt('pending@example.test'));
    assert.equal((await db.query("select public.prepare_rider_verification('pending') as auth_id")).rows[0].auth_id, ids.pending);
    await assert.rejects(submitProof(db, 'pending', paths), /New verification images/);
    const reconsideration = await uploadPair(db, ids.pending, 21);
    const submitted = await submitProof(db, 'pending', reconsideration);
    assert.equal(submitted.status, 'pending'); assert.equal(submitted.availability, 'offline');
  } finally { await db.close(); }
});

test('an incompatible existing bucket makes the whole migration fail instead of changing it', async () => {
  const db = await setup();
  try {
    await db.exec("update storage.buckets set public=true where id='rider-verification'");
    await assert.rejects(db.exec(migration), /Existing rider-verification bucket is incompatible/);
    await db.exec('rollback');
    assert.equal((await db.query("select public from storage.buckets where id='rider-verification'")).rows[0].public, true);
  } finally { await db.close(); }
});

test('first installation rolls back completely when bucket settings, RLS, or client role safety are incompatible', async () => {
  const db = await setup({ applyMigration: false });
  try {
    await db.exec("insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values ('rider-verification','rider-verification',true,10485760,array['image/jpeg','image/png','image/webp'])");
    await assert.rejects(db.exec(migration), /Existing rider-verification bucket is incompatible/);
    await db.exec('rollback');
    assert.equal((await db.query("select public from storage.buckets where id='rider-verification'")).rows[0].public, true);
    assert.equal((await db.query("select to_regnamespace('deliveryboys_rider_guard') as schema")).rows[0].schema, null);
    assert.equal((await db.query("select count(*)::int n from information_schema.columns where table_schema='public' and table_name='users' and column_name='selfie_url'")).rows[0].n, 0);
    await db.exec("delete from storage.buckets where id='rider-verification'; alter table storage.buckets disable row level security");
    await assert.rejects(db.exec(migration), /Storage bucket and object RLS must be enabled/);
    await db.exec('rollback');
    assert.equal((await db.query("select count(*)::int n from storage.buckets where id='rider-verification'")).rows[0].n, 0);
    assert.equal((await db.query("select to_regnamespace('deliveryboys_rider_guard') as schema")).rows[0].schema, null);
    await db.exec('alter table storage.buckets enable row level security; alter role anon bypassrls');
    await assert.rejects(db.exec(migration), /Client roles must not bypass storage RLS/);
    await db.exec('rollback');
    assert.equal((await db.query("select count(*)::int n from storage.buckets where id='rider-verification'")).rows[0].n, 0);
    assert.equal((await db.query("select to_regnamespace('deliveryboys_rider_guard') as schema")).rows[0].schema, null);
  } finally { await db.close(); }
});

test('the step-1 manager compatibility RPC still requires a link and accepts the two supported methods', async () => {
  const db = await setup();
  try {
    await as(db, 'anon');
    await assert.rejects(db.query('select * from public.my_step1_manager_identity()'), /permission denied/);
    await as(db, 'authenticated', ids.manager, jwt('support.deliveryboysgh@gmail.com'));
    await db.query("insert into public.users(id,role,name,email) values('manager','manager','Manager','support.deliveryboysgh@gmail.com')");
    assert.deepEqual((await db.query('select * from public.my_step1_manager_identity()')).rows, []); // never auto-links
    assert.equal((await db.query('select * from public.link_auth_user()')).rows[0].result, 'linked');
    assert.deepEqual((await db.query('select * from public.my_step1_manager_identity()')).rows, [{ app_user_id: 'manager', app_role: 'manager' }]);
    await as(db, 'authenticated', ids.manager, JSON.stringify({ email: 'support.deliveryboysgh@gmail.com', app_metadata: { provider: 'email' }, amr: [{ method: 'password' }] }));
    assert.deepEqual((await db.query('select * from public.my_step1_manager_identity()')).rows, [{ app_user_id: 'manager', app_role: 'manager' }]);
    await as(db, 'authenticated', ids.manager, JSON.stringify({ email: 'support.deliveryboysgh@gmail.com', app_metadata: { provider: 'google' }, amr: [{ method: 'otp' }] }));
    assert.deepEqual((await db.query('select * from public.my_step1_manager_identity()')).rows, []);
    await as(db, 'authenticated', ids.other, jwt('other@example.test'));
    assert.deepEqual((await db.query('select * from public.my_step1_manager_identity()')).rows, []);
  } finally { await db.close(); }
});

test('support manager Google and password sessions can approve and reject, while other identities and methods fail closed', async () => {
  const db = await setup();
  const support = 'support.deliveryboysgh@gmail.com';
  const password = JSON.stringify({ email: support, app_metadata: { provider: 'email' }, amr: [{ method: 'password' }] });
  // A primary email provider is not the provider of this OAuth session.
  const google = JSON.stringify({ email: support, app_metadata: { provider: 'email' }, amr: [{ method: 'oauth' }] });
  const otp = JSON.stringify({ email: support, app_metadata: { provider: 'google' }, amr: [{ method: 'otp' }] });
  try {
    await as(db, 'anon');
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, false);
    await assert.rejects(db.query('select * from public.my_manager_identity()'), /permission denied/);
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);

    await as(db, 'authenticated', ids.manager, google);
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows, []); // no auto-creation
    await db.query("insert into public.users(id,role,name,email) values ('support-manager','manager','Owner','support.deliveryboysgh@gmail.com')");
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows,
      [{ app_user_id: 'support-manager', auth_user_id: ids.manager }]); // an existing unlinked manager is usable
    await db.query("update public.users set status='approved' where id='pending'");
    assert.equal((await db.query("select status from public.users where id='pending'")).rows[0].status, 'approved');
    await db.query("update public.users set status='rejected',availability='offline' where id='pending'");
    assert.deepEqual((await db.query("select status,availability from public.users where id='pending'")).rows[0],
      { status: 'rejected', availability: 'offline' });

    await as(db, 'authenticated', ids.manager, password);
    assert.equal((await db.query('select public.is_manager() as allowed')).rows[0].allowed, false); // old helper remains unchanged
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, true);
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows,
      [{ app_user_id: 'support-manager', auth_user_id: ids.manager }]);
    await db.query("update public.users set status='rejected',availability='offline' where id='pending'");
    assert.deepEqual((await db.query("select status,availability from public.users where id='pending'")).rows[0],
      { status: 'rejected', availability: 'offline' });
    await db.query("update public.users set status='approved' where id='pending'");
    await db.query("update public.users set status='rejected',availability='offline' where id='pending'");

    await as(db, 'authenticated', ids.manager, otp);
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows, []);
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    // Even claims that would fool the legacy is_manager() cannot replace the
    // Auth user's verified email in the new rider guard.
    await as(db, 'authenticated', ids.other, jwt(support));
    assert.equal((await db.query('select public.is_manager() as allowed')).rows[0].allowed, true);
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, false);
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    await db.exec(`reset role; update auth.users set email='${support}' where id='${ids.unconfirmed}'`);
    await as(db, 'authenticated', ids.unconfirmed, password);
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, false);

    // OAuth AMR is generic: while an additional OAuth/SSO provider is linked,
    // do not guess which provider authenticated this session.
    await db.exec(`reset role; insert into auth.identities(user_id,provider) values ('${ids.manager}','github')`);
    await as(db, 'authenticated', ids.manager, google);
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows, []);
    await assert.rejects(db.query("update public.users set status='approved' where id='pending'"), /manager/);
    await as(db, 'authenticated', ids.manager, password);
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, true);
    await db.exec(`reset role; delete from auth.identities where user_id='${ids.manager}' and provider='github'`);

    await as(db, 'authenticated', ids.manager, google);
    // The same generic OAuth claims now pass: this demonstrates the documented
    // stale-token limitation, not proof of which provider issued the session.
    assert.equal((await db.query('select public.deliveryboys_is_verified_manager() as allowed')).rows[0].allowed, true);
    await db.query("insert into public.users(id,role,name,email) values ('duplicate-manager','manager','Duplicate','support.deliveryboysgh@gmail.com')");
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows, []); // never pick a duplicate
    await db.exec(`reset role; delete from public.users where id='duplicate-manager'; update public.users set auth_user_id='${ids.other}' where id='support-manager'`);
    await as(db, 'authenticated', ids.manager, google);
    assert.deepEqual((await db.query('select * from public.my_manager_identity()')).rows, []); // another Auth link is not overwritten
    assert.equal((await db.query("select auth_user_id from public.users where id='support-manager'")).rows[0].auth_user_id, ids.other);
  } finally { await db.close(); }
});
