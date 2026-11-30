-- One coordinated deployment step for PR #8. NOT APPLIED BY THIS PR.
-- Prerequisites: public.users/auth_user_id, auth.uid(), auth.jwt(), auth.users,
-- auth.identities and public.orders as in step 1. The step-1 identity helpers
-- are tightened so recovery sessions cannot become application identities.
-- Run as the trusted database owner after reviewing docs/signin-rider-review.md.
-- Existing policies and historical rows are not dropped or deleted here.
-- This is not a substitute for step 3's identity, RLS and service-API work.
-- The bucket, columns, private records and storage policies below are additive.

begin;

-- Historical identity drafts use a different private link table and RPCs.
-- Do not guess whether their profiles are unlinked or leave a second binding
-- path active. Stop atomically; no legacy object is changed or removed here.
do $$
begin
  if to_regclass('deliveryboys_private.account_identity_links') is not null
     or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and (p.proname in ('register_google_profile', 'my_deliveryboys_identities', 'review_rider_application')
         or (p.proname = 'link_auth_user' and p.pronargs <> 0)))
     or exists(select 1 from pg_catalog.pg_constraint c join pg_catalog.pg_class r on r.oid = c.conrelid
       join pg_catalog.pg_namespace n on n.oid = r.relnamespace
       where n.nspname = 'deliveryboys_rider_guard' and c.contype = 'f' and c.confrelid = to_regclass('auth.users')) then
    raise exception 'Incompatible historical identity binding path or Auth foreign key is installed; stop for review';
  end if;
end;
$$;

create schema if not exists deliveryboys_rider_guard;
revoke all on schema deliveryboys_rider_guard from public, anon, authenticated;

-- Existing profiles are considered complete. Only server-created Google
-- onboarding profiles start incomplete; no historical user row is deleted.
alter table public.users add column if not exists onboarding_completed boolean not null default true;
-- Additive compatibility column only: sensitive URLs/paths are never written
-- here. public.users is currently world-readable; evidence lives below instead.
alter table public.users add column if not exists selfie_url text;
comment on column public.users.selfie_url is 'Compatibility column; new verification selfies are stored in private server-side records, not this public row.';

-- Auth UUIDs are checked by the server operations, not foreign keys to
-- auth.users: such foreign keys would install internal triggers on Auth and
-- could cascade or block Auth deletion. Orphan cleanup is not provided here.
create table if not exists deliveryboys_rider_guard.profile_bindings (
  app_user_id text primary key references public.users(id) on delete cascade,
  auth_user_id uuid not null,
  app_role text not null check (app_role in ('customer', 'rider')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(auth_user_id, app_role)
);
create table if not exists deliveryboys_rider_guard.transition_context (
  transaction_id bigint not null,
  backend_pid integer not null,
  auth_user_id uuid not null,
  app_user_id text not null,
  action text not null check (action in ('step2_application', 'google_onboarding', 'verification_submission')),
  primary key (transaction_id, backend_pid, auth_user_id, app_user_id, action)
);
alter table deliveryboys_rider_guard.profile_bindings enable row level security;
alter table deliveryboys_rider_guard.transition_context enable row level security;
revoke all on deliveryboys_rider_guard.profile_bindings from public, anon, authenticated;
revoke all on deliveryboys_rider_guard.transition_context from public, anon, authenticated;

-- Existing profiles with no present Auth login are on hold. A dangling Auth
-- UUID or a private binding for the wrong role is not a login. Their public
-- email was editable and is not proof of ownership. Keep an immutable, private
-- snapshot so later email edits cannot free the old address for a same-role
-- registration. This does not attest an owner, create an Auth account, or
-- enable any claim path. Existing links are not proof of their original history.
create table if not exists deliveryboys_rider_guard.legacy_profile_emails (
  app_user_id text primary key references public.users(id) on delete restrict,
  app_role text,
  initial_email text
);
-- IF NOT EXISTS cannot repair an older table. Check the invariants necessary
-- for null-role/phone-only holds and for preserving one snapshot per profile.
do $$
declare
  r oid := 'deliveryboys_rider_guard.legacy_profile_emails'::regclass;
  app_col smallint;
  user_col smallint;
begin
  select attnum into app_col from pg_catalog.pg_attribute where attrelid = r and attname = 'app_user_id' and not attisdropped;
  select attnum into user_col from pg_catalog.pg_attribute where attrelid = 'public.users'::regclass and attname = 'id' and not attisdropped;
  if (select count(*) from pg_catalog.pg_attribute a where a.attrelid = r and not a.attisdropped and (
       (a.attname = 'app_user_id' and a.atttypid = 'text'::regtype and a.attnotnull)
       or (a.attname in ('app_role', 'initial_email') and a.atttypid = 'text'::regtype and not a.attnotnull))) <> 3
     or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'p'
       and c.conkey = array[app_col]::smallint[])
     or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'f'
       and c.confrelid = 'public.users'::regclass and c.conkey = array[app_col]::smallint[]
       and c.confkey = array[user_col]::smallint[] and c.confdeltype = 'r') then
    raise exception 'Incompatible legacy profile hold table; stop for review';
  end if;
end;
$$;
insert into deliveryboys_rider_guard.legacy_profile_emails(app_user_id, app_role, initial_email)
  select u.id, u.role::text, nullif(lower(trim(u.email)), '') from public.users u
  where not exists(select 1 from auth.users a where a.id = u.auth_user_id)
    and not exists(select 1 from deliveryboys_rider_guard.profile_bindings b
      join auth.users a on a.id = b.auth_user_id
      where b.app_user_id = u.id and b.app_role = u.role::text)
  on conflict (app_user_id) do nothing;
alter table deliveryboys_rider_guard.legacy_profile_emails enable row level security;
revoke all on deliveryboys_rider_guard.legacy_profile_emails from public, anon, authenticated, service_role;

-- Even a privileged wrapper must not link a held profile. Deletion and changes
-- to its stored email are also refused so the hold cannot be sidestepped through
-- the pre-existing permissive public.users policy. Review is required to lift
-- a hold; no release or email-attestation operation is supplied by this PR.
create or replace function deliveryboys_rider_guard.guard_held_profile()
returns trigger language plpgsql security definer set search_path = pg_catalog as $$
begin
  if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = old.id) then
    if tg_op = 'DELETE' then raise exception 'Account needs review' using errcode = '42501'; end if;
    if new.auth_user_id is distinct from old.auth_user_id
       or lower(trim(new.email)) is distinct from lower(trim(old.email)) then
      raise exception 'Account needs review' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function deliveryboys_rider_guard.guard_held_profile() from public, anon, authenticated;
create or replace trigger deliveryboys_pr8_held_profile before update or delete on public.users
for each row execute function deliveryboys_rider_guard.guard_held_profile();

create or replace function deliveryboys_rider_guard.guard_held_binding()
returns trigger language plpgsql security definer set search_path = pg_catalog as $$
begin
  if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = new.app_user_id) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function deliveryboys_rider_guard.guard_held_binding() from public, anon, authenticated;
create or replace trigger deliveryboys_pr8_held_binding before insert or update on deliveryboys_rider_guard.profile_bindings
for each row execute function deliveryboys_rider_guard.guard_held_binding();

-- A recovery request may only pin an already-linked profile; it is not a
-- profile binding or ownership proof. Keep the role/email/Auth/profile tuple
-- across retries even if another operation later removes or replaces a row.
-- There are deliberately no foreign keys that could erase it on deletion or
-- create triggers on auth.users. A differing tuple fails closed, not re-pinned.
create table if not exists deliveryboys_rider_guard.password_recovery_pins (
  app_role text not null check (app_role in ('customer', 'rider')),
  email text not null,
  auth_user_id uuid not null,
  app_user_id text not null,
  created_at timestamptz not null default now(),
  primary key (app_role, email),
  unique (app_role, auth_user_id),
  unique (app_role, app_user_id)
);
-- A pre-existing table must not silently omit uniqueness or add a foreign key
-- that can cascade away a continuity pin. These checks are not a full schema
-- or data provenance audit of an existing table.
do $$
declare
  r oid := 'deliveryboys_rider_guard.password_recovery_pins'::regclass;
  role_col smallint;
  email_col smallint;
  auth_col smallint;
  app_col smallint;
begin
  select attnum into role_col from pg_catalog.pg_attribute where attrelid = r and attname = 'app_role' and not attisdropped;
  select attnum into email_col from pg_catalog.pg_attribute where attrelid = r and attname = 'email' and not attisdropped;
  select attnum into auth_col from pg_catalog.pg_attribute where attrelid = r and attname = 'auth_user_id' and not attisdropped;
  select attnum into app_col from pg_catalog.pg_attribute where attrelid = r and attname = 'app_user_id' and not attisdropped;
  if (select count(*) from pg_catalog.pg_attribute a where a.attrelid = r and not a.attisdropped and a.attnotnull and (
       (a.attname in ('app_role','email','app_user_id') and a.atttypid = 'text'::regtype)
       or (a.attname = 'auth_user_id' and a.atttypid = 'uuid'::regtype)
       or (a.attname = 'created_at' and a.atttypid = 'timestamptz'::regtype))) <> 5
     or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'p'
       and c.conkey = array[role_col, email_col]::smallint[])
     or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'u'
       and c.conkey = array[role_col, auth_col]::smallint[])
     or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'u'
       and c.conkey = array[role_col, app_col]::smallint[])
     or exists(select 1 from pg_catalog.pg_constraint c where c.conrelid = r and c.contype = 'f') then
    raise exception 'Incompatible password recovery continuity table; stop for review';
  end if;
end;
$$;
alter table deliveryboys_rider_guard.password_recovery_pins enable row level security;
revoke all on deliveryboys_rider_guard.password_recovery_pins from public, anon, authenticated, service_role;

-- Additive, private evidence and replay history. Paths and storage ETags must
-- never be put in public.users. The current pointer is tied to the submitting
-- Auth identity; public email edits cannot grant access to someone else's proof.
create table if not exists deliveryboys_rider_guard.verification_submissions (
  id uuid primary key,
  app_user_id text not null references public.users(id),
  auth_user_id uuid not null,
  national_id_path text not null,
  selfie_path text not null,
  submitted_at timestamptz not null default clock_timestamp()
);
create table if not exists deliveryboys_rider_guard.verification_used_objects (
  object_id uuid primary key,
  path text not null unique,
  auth_user_id uuid not null,
  etag text not null,
  submission_id uuid not null references deliveryboys_rider_guard.verification_submissions(id),
  unique (auth_user_id, etag)
);
create table if not exists deliveryboys_rider_guard.verification_current (
  app_user_id text primary key references public.users(id),
  auth_user_id uuid not null,
  submission_id uuid not null unique references deliveryboys_rider_guard.verification_submissions(id)
);
-- Profile photos are deliberately customer-visible, unlike ID/selfie images.
-- Store a small, separately selected JPEG on demand rather than making any
-- storage bucket public or embedding image bytes in every public users row.
create table if not exists deliveryboys_rider_guard.rider_profile_photos (
  app_user_id text primary key references public.users(id),
  revision uuid not null,
  jpeg bytea not null check (octet_length(jpeg) between 5 and 262144)
);
alter table deliveryboys_rider_guard.verification_submissions enable row level security;
alter table deliveryboys_rider_guard.verification_used_objects enable row level security;
alter table deliveryboys_rider_guard.verification_current enable row level security;
alter table deliveryboys_rider_guard.rider_profile_photos enable row level security;
revoke all on deliveryboys_rider_guard.verification_submissions from public, anon, authenticated;
revoke all on deliveryboys_rider_guard.verification_used_objects from public, anon, authenticated;
revoke all on deliveryboys_rider_guard.verification_current from public, anon, authenticated;
revoke all on deliveryboys_rider_guard.rider_profile_photos from public, anon, authenticated;

-- Add the private evidence bucket without changing an existing bucket. If an
-- incompatible bucket already exists, abort the whole migration for review.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('rider-verification', 'rider-verification', false, 10485760, array['image/jpeg','image/png','image/webp']::text[])
on conflict (id) do nothing;
do $$
begin
  if not exists(select 1 from storage.buckets b where b.id = 'rider-verification'
    and b.name = 'rider-verification' and b.public is false and b.file_size_limit = 10485760
    and b.allowed_mime_types @> array['image/jpeg','image/png','image/webp']::text[]
    and b.allowed_mime_types <@ array['image/jpeg','image/png','image/webp']::text[]) then
    raise exception 'Existing rider-verification bucket is incompatible; review it before migration';
  end if;
  if (select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'storage' and c.relname in ('objects', 'buckets') and c.relrowsecurity) <> 2 then
    raise exception 'Storage bucket and object RLS must be enabled before migration';
  end if;
  if exists(select 1 from pg_catalog.pg_roles r where r.rolname in ('anon','authenticated')
    and (r.rolbypassrls or r.rolsuper)) then
    raise exception 'Client roles must not bypass storage RLS';
  end if;
end;
$$;

-- Auth methods are checked from the signed session, not account metadata.
-- Phone numbers on public.users are contact details only. A password session
-- is rejected if Auth has a linked phone/phone identity, because generic AMR
-- does not say whether the email or phone was used as the identifier.
-- Generic OAuth AMR cannot prove its provider after an identity is unlinked;
-- the deployment gate in docs/signin-rider-review.md still applies.
create or replace function deliveryboys_rider_guard.has_verified_email()
returns boolean language sql stable set search_path = pg_catalog as $$
  select auth.uid() is not null and exists(select 1 from auth.users a
    where a.id = auth.uid() and a.email_confirmed_at is not null and nullif(trim(a.email), '') is not null);
$$;
create or replace function deliveryboys_rider_guard.has_password_session()
returns boolean language sql stable set search_path = pg_catalog as $$
  select deliveryboys_rider_guard.has_verified_email()
    and coalesce(auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"email/signup"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"recovery"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"magiclink"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"otp"}]'::jsonb, false)
    and exists(select 1 from auth.users a where a.id = auth.uid() and nullif(trim(a.phone), '') is null)
    and not exists(select 1 from auth.identities i where i.user_id = auth.uid() and i.provider = 'phone');
$$;
create or replace function deliveryboys_rider_guard.has_google_session()
returns boolean language sql stable set search_path = pg_catalog as $$
  select deliveryboys_rider_guard.has_verified_email()
    and coalesce(auth.jwt()->'amr' @> '[{"method":"oauth"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"email/signup"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"recovery"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"magiclink"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"otp"}]'::jsonb, false)
    and exists(select 1 from auth.identities i where i.user_id = auth.uid() and i.provider = 'google')
    and not exists(select 1 from auth.identities i where i.user_id = auth.uid()
      and (i.provider is null or i.provider not in ('google', 'email', 'phone')));
$$;
create or replace function deliveryboys_rider_guard.has_delivery_session()
returns boolean language sql stable set search_path = pg_catalog as $$
  select deliveryboys_rider_guard.has_password_session() or deliveryboys_rider_guard.has_google_session();
$$;
-- The trusted setup endpoint sends a PKCE recovery link. Neither this session
-- nor a normal signup-confirmation session opens a delivery or manager session.
-- A mixed method cannot be substituted for this recovery-link session.
create or replace function deliveryboys_rider_guard.has_password_setup_session()
returns boolean language sql stable set search_path = pg_catalog as $$
  select deliveryboys_rider_guard.has_verified_email()
    and coalesce(auth.jwt()->'amr' @> '[{"method":"recovery"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"oauth"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"email/signup"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"magiclink"}]'::jsonb, false)
    and not coalesce(auth.jwt()->'amr' @> '[{"method":"otp"}]'::jsonb, false);
$$;
revoke all on function deliveryboys_rider_guard.has_verified_email() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.has_password_session() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.has_google_session() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.has_delivery_session() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.has_password_setup_session() from public, anon, authenticated;

-- This helper is not callable by clients. The fixed-role public wrappers accept
-- a profile only after a confirmed email/password Auth session. Phone is
-- optional contact data and is neither a signup identifier nor a duplicate key.
create or replace function deliveryboys_rider_guard.register_profile(
  p_kind text, p_name text, p_email text, p_phone text,
  p_vehicle_type text, p_vehicle_plate text, p_national_id_url text,
  p_photo_url text
) returns setof public.users
language plpgsql set search_path = pg_catalog as $$
declare
  v_name text := nullif(trim(p_name), '');
  v_email text := nullif(lower(trim(p_email)), '');
  v_auth_email text;
  v_phone text := nullif(trim(p_phone), '');
  v_row public.users%rowtype;
begin
  if p_kind is null or p_kind not in ('customer', 'rider') then
    raise exception 'Unsupported registration operation' using errcode = '22023';
  end if;
  if v_name is null or length(v_name) > 120 then
    raise exception 'Valid name required' using errcode = '22023';
  end if;
  if v_email is null or length(v_email) > 320 or strpos(v_email, '@') < 2 or right(v_email, 1) = '@' then
    raise exception 'Valid email required' using errcode = '22023';
  end if;
  if length(coalesce(v_phone, '')) > 40 then raise exception 'Invalid phone' using errcode = '22023'; end if;
  if v_email = 'support.deliveryboysgh@gmail.com' then
    raise exception 'Manager email cannot be registered here' using errcode = '42501';
  end if;
  if not deliveryboys_rider_guard.has_password_session() then
    raise exception 'Verified email and password sign-in required' using errcode = '42501';
  end if;
  select lower(trim(a.email)) into v_auth_email from auth.users a where a.id = auth.uid();
  if v_auth_email is distinct from v_email then
    raise exception 'Email must match the verified sign-in' using errcode = '42501';
  end if;
  if p_kind = 'rider' and (p_vehicle_type is null or p_vehicle_type not in ('motorcycle', 'car', 'van', 'truck')
      or p_vehicle_plate is null or length(trim(p_vehicle_plate)) not between 1 and 40) then
    raise exception 'Valid vehicle details required' using errcode = '22023';
  end if;
  -- Compatibility parameters are retained, but new proof and photos must go
  -- through the separate private verification submission, not public URLs.
  if nullif(trim(p_national_id_url), '') is not null or nullif(trim(p_photo_url), '') is not null then
    raise exception 'Submit verification images through the private operation' using errcode = '22023';
  end if;

  -- Serialize by Auth identity and by same-role email; do not modify historical
  -- duplicates or use an optional phone to decide account identity.
  perform pg_advisory_xact_lock(hashtextextended('binding:' || auth.uid()::text || ':' || p_kind, 0));
  perform pg_advisory_xact_lock(hashtextextended('signup:' || p_kind || ':email:' || v_email, 0));
  if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l
       where l.app_role = p_kind and l.initial_email = v_email)
     or exists(select 1 from public.users u where u.role = p_kind and lower(trim(u.email)) = v_email
       and u.auth_user_id is null and not exists(select 1 from deliveryboys_rider_guard.profile_bindings b where b.app_user_id = u.id)) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  if exists(select 1 from public.users u where u.role = p_kind and lower(trim(u.email)) = v_email)
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b where b.auth_user_id = auth.uid() and b.app_role = p_kind)
     or exists(select 1 from public.users u where u.auth_user_id = auth.uid() and u.role = p_kind) then
    raise exception 'Account already exists for this email and role' using errcode = '23505';
  end if;

  if p_kind = 'customer' then
    insert into public.users(id, role, name, email, phone, verified)
      values(gen_random_uuid()::text, 'customer', v_name, v_email, v_phone, true)
      returning * into v_row;
  else
    insert into public.users(id, role, name, email, phone, verified, vehicle_type,
      vehicle_plate, status, availability, total_deliveries, rating, earnings, national_id_url, photo_url)
      values(gen_random_uuid()::text, 'rider', v_name, v_email, v_phone, true, p_vehicle_type,
        trim(p_vehicle_plate), 'pending', 'offline', 0, 0, 0, null, null)
      returning * into v_row;
  end if;
  insert into deliveryboys_rider_guard.profile_bindings(app_user_id, auth_user_id, app_role, completed_at)
    values(v_row.id, auth.uid(), p_kind, clock_timestamp());
  return next v_row;
end;
$$;
revoke all on function deliveryboys_rider_guard.register_profile(text,text,text,text,text,text,text,text) from public, anon, authenticated;

create or replace function public.register_direct_customer(p_name text, p_email text, p_phone text)
returns setof public.users language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.register_profile('customer', p_name, p_email, p_phone, null, null, null, null);
$$;
create or replace function public.register_direct_rider(p_name text, p_email text, p_phone text,
  p_vehicle_type text, p_vehicle_plate text, p_national_id_url text, p_photo_url text)
returns setof public.users language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.register_profile('rider', p_name, p_email, p_phone,
    p_vehicle_type, p_vehicle_plate, p_national_id_url, p_photo_url);
$$;
revoke all on function public.register_direct_customer(text,text,text) from public, anon, authenticated;
revoke all on function public.register_direct_rider(text,text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.register_direct_customer(text,text,text) to authenticated;
grant execute on function public.register_direct_rider(text,text,text,text,text,text,text) to authenticated;

-- The completion form must not mistake a confirmation/recovery/Google session
-- for the password session required by register_profile. Return only the
-- current verified Auth identity; the registration RPC validates again.
create or replace function public.password_registration_identity()
returns table(auth_user_id uuid, email text)
language sql stable security definer set search_path = pg_catalog as $$
  select a.id, lower(trim(a.email)) from auth.users a
    where a.id = auth.uid() and deliveryboys_rider_guard.has_password_session();
$$;
revoke all on function public.password_registration_identity() from public, anon, authenticated;
grant execute on function public.password_registration_identity() to authenticated;

-- Resolve a previously linked profile only. Matching a public email, a
-- confirmed Auth account or a Google identity is not proof that an unlinked
-- profile belongs to that login. Such profiles remain on hold; conflicts fail
-- without binding or creating an application profile.
create or replace function deliveryboys_rider_guard.resolve_existing_profile(p_kind text)
returns table(profile_id text, needs_onboarding boolean)
language plpgsql set search_path = pg_catalog as $$
declare
  v_email text;
  v_count bigint;
  v_row public.users%rowtype;
  v_binding deliveryboys_rider_guard.profile_bindings%rowtype;
begin
  if p_kind is null or p_kind not in ('customer', 'rider') then
    raise exception 'Unsupported profile role' using errcode = '22023';
  end if;
  if not deliveryboys_rider_guard.has_delivery_session() then
    raise exception 'Verified email/password or Google sign-in required' using errcode = '42501';
  end if;
  select lower(trim(a.email)) into v_email from auth.users a where a.id = auth.uid();
  if v_email = 'support.deliveryboysgh@gmail.com' then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('binding:' || auth.uid()::text || ':' || p_kind, 0));
  perform pg_advisory_xact_lock(hashtextextended('signup:' || p_kind || ':email:' || v_email, 0));
  select count(*) into v_count from public.users u where u.role = p_kind and lower(trim(u.email)) = v_email;
  if v_count > 1 then raise exception 'Account needs review' using errcode = '42501'; end if;
  if v_count = 0 then
    if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_role = p_kind
      and v_email = l.initial_email) then
      raise exception 'Account needs review' using errcode = '42501';
    end if;
    return;
  end if;
  select u.* into v_row from public.users u where u.role = p_kind and lower(trim(u.email)) = v_email for update;
  select b.* into v_binding from deliveryboys_rider_guard.profile_bindings b where b.app_user_id = v_row.id for update;
  if (v_row.auth_user_id is not null and v_row.auth_user_id is distinct from auth.uid())
     or (v_binding.app_user_id is not null and (v_binding.auth_user_id is distinct from auth.uid() or v_binding.app_role <> p_kind))
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b
       where b.auth_user_id = auth.uid() and b.app_role = p_kind and b.app_user_id <> v_row.id)
     or exists(select 1 from public.users u where u.auth_user_id = auth.uid() and u.role = p_kind and u.id <> v_row.id)
     or exists(select 1 from deliveryboys_rider_guard.verification_current c
       where c.app_user_id = v_row.id and c.auth_user_id <> auth.uid()) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = v_row.id)
     or (v_binding.app_user_id is null and v_row.auth_user_id is null) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  if v_row.onboarding_completed is null then
    raise exception 'Account onboarding needs review' using errcode = '42501';
  elsif not v_row.onboarding_completed then
    if v_binding.app_user_id is null or v_binding.completed_at is not null then
      raise exception 'Account onboarding needs review' using errcode = '42501';
    end if;
  elsif v_binding.app_user_id is null then
    -- This was already linked before this migration, not a new email claim.
    insert into deliveryboys_rider_guard.profile_bindings(app_user_id, auth_user_id, app_role, completed_at)
      values(v_row.id, auth.uid(), p_kind, clock_timestamp());
  elsif v_binding.completed_at is null then
    raise exception 'Account onboarding needs review' using errcode = '42501';
  end if;
  return query select v_row.id, not v_row.onboarding_completed;
end;
$$;
revoke all on function deliveryboys_rider_guard.resolve_existing_profile(text) from public, anon, authenticated;
create or replace function public.resolve_delivery_identity(p_role text)
returns table(profile_id text, auth_user_id uuid, needs_onboarding boolean)
language sql security definer set search_path = pg_catalog as $$
  select r.profile_id, auth.uid(), r.needs_onboarding from deliveryboys_rider_guard.resolve_existing_profile(p_role) r;
$$;
revoke all on function public.resolve_delivery_identity(text) from public, anon, authenticated;
grant execute on function public.resolve_delivery_identity(text) to authenticated;

-- This lookup is exclusively for the trusted server. It never creates or
-- binds an account. Only a unique, already-linked customer/rider profile may
-- receive a recovery link; unlinked, held, duplicate and conflicting rows fail
-- closed. The public HTTP response does not disclose the result.
create or replace function public.password_setup_action(p_role text, p_email text)
returns text language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_email text := nullif(lower(trim(p_email)), '');
  v_count bigint;
  v_auth_id uuid;
  v_row public.users%rowtype;
  v_binding deliveryboys_rider_guard.profile_bindings%rowtype;
begin
  if p_role is null or p_role not in ('customer','rider') or v_email is null
     or length(v_email) > 320 or strpos(v_email, '@') < 2 or right(v_email, 1) = '@'
     or v_email = 'support.deliveryboysgh@gmail.com' then return 'unavailable'; end if;
  select count(*) into v_count from public.users u where u.role = p_role and lower(trim(u.email)) = v_email;
  if v_count <> 1 then return 'unavailable'; end if;
  select u.* into v_row from public.users u where u.role = p_role and lower(trim(u.email)) = v_email;
  if v_row.onboarding_completed is not true
     or exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = v_row.id) then
    return 'review';
  end if;
  select count(*), min(a.id::text)::uuid into v_count, v_auth_id from auth.users a where lower(trim(a.email)) = v_email;
  -- Count all matching Auth rows before requiring confirmation, so a second
  -- unconfirmed login cannot be ignored as a duplicate. The address must
  -- already be confirmed before the endpoint asks Auth to send recovery mail.
  if v_count <> 1 or not exists(select 1 from auth.users a
    where a.id = v_auth_id and a.email_confirmed_at is not null) then return 'review'; end if;
  select b.* into v_binding from deliveryboys_rider_guard.profile_bindings b where b.app_user_id = v_row.id;
  if (v_row.auth_user_id is null and v_binding.app_user_id is null)
     or (v_row.auth_user_id is not null and v_row.auth_user_id <> v_auth_id)
     or (v_binding.app_user_id is not null and (v_binding.auth_user_id <> v_auth_id
         or v_binding.app_role <> p_role or v_binding.completed_at is null))
     or exists(select 1 from public.users u where u.id <> v_row.id and u.role = p_role and u.auth_user_id = v_auth_id)
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b
       where b.app_user_id <> v_row.id and b.app_role = p_role and b.auth_user_id = v_auth_id)
     or exists(select 1 from deliveryboys_rider_guard.verification_current c
       where c.app_user_id = v_row.id and c.auth_user_id <> v_auth_id)
     or exists(select 1 from deliveryboys_rider_guard.password_recovery_pins p
       where p.app_role = p_role and (p.email = v_email or p.auth_user_id = v_auth_id or p.app_user_id = v_row.id)
         and (p.email <> v_email or p.auth_user_id <> v_auth_id or p.app_user_id <> v_row.id)) then return 'review'; end if;
  return 'recovery';
end;
$$;
revoke all on function public.password_setup_action(text,text) from public, anon, authenticated;
grant execute on function public.password_setup_action(text,text) to service_role;

-- The service pins only the exact already-linked tuple before issuing mail.
-- A failed mail or password update leaves that tuple in place for a retry.
-- Conflicts fail closed and this operation never updates a profile or Auth.
create or replace function public.prepare_password_recovery(p_role text, p_email text)
returns text language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_email text := nullif(lower(trim(p_email)), '');
  v_auth_id uuid;
  v_app_id text;
begin
  if public.password_setup_action(p_role, v_email) <> 'recovery' then return 'review'; end if;
  select min(a.id::text)::uuid into v_auth_id from auth.users a where lower(trim(a.email)) = v_email;
  if v_auth_id is null then return 'review'; end if;
  perform pg_advisory_xact_lock(hashtextextended('binding:' || v_auth_id::text || ':' || p_role, 0));
  perform pg_advisory_xact_lock(hashtextextended('signup:' || p_role || ':email:' || v_email, 0));
  if public.password_setup_action(p_role, v_email) <> 'recovery' then return 'review'; end if;
  select u.id into v_app_id from public.users u
    where u.role = p_role and lower(trim(u.email)) = v_email for update;
  if v_app_id is null then return 'review'; end if;
  perform 1 from deliveryboys_rider_guard.profile_bindings b where b.app_user_id = v_app_id for update;
  if public.password_setup_action(p_role, v_email) <> 'recovery'
     or not exists(select 1 from auth.users a where a.id = v_auth_id and lower(trim(a.email)) = v_email) then
    return 'review';
  end if;
  insert into deliveryboys_rider_guard.password_recovery_pins(app_role, email, auth_user_id, app_user_id)
    values(p_role, v_email, v_auth_id, v_app_id) on conflict do nothing;
  if not exists(select 1 from deliveryboys_rider_guard.password_recovery_pins p
    where p.app_role = p_role and p.email = v_email and p.auth_user_id = v_auth_id and p.app_user_id = v_app_id) then
    return 'review';
  end if;
  return 'recovery';
end;
$$;
revoke all on function public.prepare_password_recovery(text,text) from public, anon, authenticated;
grant execute on function public.prepare_password_recovery(text,text) to service_role;

create or replace function public.signup_confirmation_identity()
returns table(auth_user_id uuid, email text)
language sql stable security definer set search_path = pg_catalog as $$
  select a.id, lower(trim(a.email)) from auth.users a
    where a.id = auth.uid() and a.email_confirmed_at is not null
      and coalesce(auth.jwt()->'amr' @> '[{"method":"email/signup"}]'::jsonb, false);
$$;

-- Recheck the exact Auth identity, role, email and existing profile binding
-- after the email link is opened. Recovery never creates or changes a binding.
create or replace function public.password_setup_identity(p_role text)
returns table(auth_user_id uuid, email text, profile_id text)
language plpgsql stable security definer set search_path = pg_catalog as $$
declare v_email text;
begin
  if not deliveryboys_rider_guard.has_password_setup_session() then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  select lower(trim(a.email)) into v_email from auth.users a where a.id = auth.uid();
  if public.password_setup_action(p_role, v_email) <> 'recovery'
     or not exists(select 1 from public.users u join deliveryboys_rider_guard.password_recovery_pins p
       on p.app_user_id = u.id and p.app_role = u.role
       where u.role = p_role and lower(trim(u.email)) = v_email
         and p.email = v_email and p.auth_user_id = auth.uid()) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  return query select auth.uid(), v_email, u.id from public.users u
    where u.role = p_role and lower(trim(u.email)) = v_email;
end;
$$;
revoke all on function public.signup_confirmation_identity() from public, anon, authenticated;
revoke all on function public.password_setup_identity(text) from public, anon, authenticated;
grant execute on function public.signup_confirmation_identity() to authenticated;
grant execute on function public.password_setup_identity(text) to authenticated;

-- Google onboarding begins only after a verified OAuth identity exists. The
-- public wrappers choose the account type and never accept an email or ID.
create or replace function deliveryboys_rider_guard.google_email()
returns text language plpgsql set search_path = pg_catalog as $$
declare v_email text;
begin
  if not deliveryboys_rider_guard.has_google_session() then
    if auth.uid() is not null and not deliveryboys_rider_guard.has_verified_email() then
      raise exception 'Verified Google email required' using errcode = '42501';
    end if;
    raise exception 'Verified Google sign-in required' using errcode = '42501';
  end if;
  select lower(trim(a.email)) into v_email from auth.users a where a.id = auth.uid();
  return v_email;
end;
$$;
revoke all on function deliveryboys_rider_guard.google_email() from public, anon, authenticated;

create or replace function deliveryboys_rider_guard.begin_google_onboarding(p_kind text)
returns table(profile_id text, needs_onboarding boolean)
language plpgsql set search_path = pg_catalog as $$
declare
  v_email text := deliveryboys_rider_guard.google_email();
  v_row public.users%rowtype;
  v_name text;
  v_existing record;
begin
  if p_kind is null or p_kind not in ('customer', 'rider') then
    raise exception 'Unsupported registration operation' using errcode = '22023';
  end if;
  select r.* into v_existing from deliveryboys_rider_guard.resolve_existing_profile(p_kind) r;
  if found then
    return query select v_existing.profile_id::text, v_existing.needs_onboarding::boolean;
    return;
  end if;
  if v_email = 'support.deliveryboysgh@gmail.com' then
    raise exception 'Manager email cannot be registered here' using errcode = '42501';
  end if;
  select left(coalesce(nullif(trim(a.raw_user_meta_data->>'full_name'), ''),
    nullif(trim(a.raw_user_meta_data->>'name'), ''), nullif(split_part(v_email, '@', 1), ''), 'Google User'), 120)
    into v_name from auth.users a where a.id = auth.uid();
  if p_kind = 'customer' then
    insert into public.users(id, role, name, email, verified, onboarding_completed)
      values(gen_random_uuid()::text, 'customer', v_name, v_email, true, false) returning * into v_row;
  else
    insert into public.users(id, role, name, email, verified, status, availability, onboarding_completed)
      values(gen_random_uuid()::text, 'rider', v_name, v_email, true, 'pending', 'offline', false) returning * into v_row;
  end if;
  insert into deliveryboys_rider_guard.profile_bindings(app_user_id, auth_user_id, app_role)
    values(v_row.id, auth.uid(), p_kind);
  return query select v_row.id, true;
end;
$$;
revoke all on function deliveryboys_rider_guard.begin_google_onboarding(text) from public, anon, authenticated;

create or replace function deliveryboys_rider_guard.complete_google_onboarding(
  p_kind text, p_name text, p_phone text, p_vehicle_type text, p_vehicle_plate text,
  p_national_id_url text, p_photo_url text
) returns setof public.users language plpgsql set search_path = pg_catalog as $$
declare
  v_email text := deliveryboys_rider_guard.google_email();
  v_name text := nullif(trim(p_name), '');
  v_phone text := nullif(trim(p_phone), '');
  v_row public.users%rowtype;
begin
  if p_kind is null or p_kind not in ('customer', 'rider') then
    raise exception 'Unsupported registration operation' using errcode = '22023';
  end if;
  if v_name is null or length(v_name) > 120 or length(coalesce(v_phone, '')) > 40 then
    raise exception 'Valid name and phone required' using errcode = '22023';
  end if;
  if p_kind = 'rider' and (p_vehicle_type is null or p_vehicle_type not in ('motorcycle', 'car', 'van', 'truck')
      or p_vehicle_plate is null or length(trim(p_vehicle_plate)) not between 1 and 40) then
    raise exception 'Valid vehicle details required' using errcode = '22023';
  end if;
  if nullif(trim(p_national_id_url), '') is not null or nullif(trim(p_photo_url), '') is not null then
    raise exception 'Submit verification images through the private operation' using errcode = '22023';
  end if;
  select u.* into v_row from public.users u join deliveryboys_rider_guard.profile_bindings g on g.app_user_id = u.id
    where g.auth_user_id = auth.uid() and g.app_role = p_kind and u.role = p_kind and lower(u.email) = v_email
    for update of u;
  if not found then raise exception 'Matching Google onboarding required' using errcode = '42501'; end if;
  if exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = v_row.id)
     or exists(select 1 from public.users u where u.id <> v_row.id and u.role = p_kind and lower(trim(u.email)) = v_email) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  insert into deliveryboys_rider_guard.transition_context(transaction_id, backend_pid, auth_user_id, app_user_id, action)
    values(txid_current(), pg_backend_pid(), auth.uid(), v_row.id, 'google_onboarding') on conflict do nothing;
  update public.users u set name = v_name, phone = v_phone,
    vehicle_type = case when p_kind = 'rider' then p_vehicle_type else u.vehicle_type end,
    vehicle_plate = case when p_kind = 'rider' then trim(p_vehicle_plate) else u.vehicle_plate end,
    onboarding_completed = true, updated_at = clock_timestamp()
    where u.id = v_row.id returning * into v_row;
  delete from deliveryboys_rider_guard.transition_context c where c.transaction_id = txid_current()
    and c.backend_pid = pg_backend_pid() and c.auth_user_id = auth.uid() and c.app_user_id = v_row.id and c.action = 'google_onboarding';
  update deliveryboys_rider_guard.profile_bindings g set completed_at = coalesce(g.completed_at, clock_timestamp())
    where g.app_user_id = v_row.id and g.auth_user_id = auth.uid();
  return next v_row;
end;
$$;
revoke all on function deliveryboys_rider_guard.complete_google_onboarding(text,text,text,text,text,text,text) from public, anon, authenticated;

create or replace function public.begin_google_customer_onboarding()
returns table(profile_id text, needs_onboarding boolean) language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.begin_google_onboarding('customer');
$$;
create or replace function public.begin_google_rider_onboarding()
returns table(profile_id text, needs_onboarding boolean) language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.begin_google_onboarding('rider');
$$;
create or replace function public.complete_google_customer_onboarding(p_name text, p_phone text)
returns setof public.users language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.complete_google_onboarding('customer', p_name, p_phone, null, null, null, null);
$$;
create or replace function public.complete_google_rider_onboarding(p_name text, p_phone text, p_vehicle_type text, p_vehicle_plate text,
  p_national_id_url text, p_photo_url text)
returns setof public.users language sql security definer set search_path = pg_catalog as $$
  select * from deliveryboys_rider_guard.complete_google_onboarding('rider', p_name, p_phone, p_vehicle_type, p_vehicle_plate, p_national_id_url, p_photo_url);
$$;
revoke all on function public.begin_google_customer_onboarding() from public, anon, authenticated;
revoke all on function public.begin_google_rider_onboarding() from public, anon, authenticated;
revoke all on function public.complete_google_customer_onboarding(text,text) from public, anon, authenticated;
revoke all on function public.complete_google_rider_onboarding(text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.begin_google_customer_onboarding() to authenticated;
grant execute on function public.begin_google_rider_onboarding() to authenticated;
grant execute on function public.complete_google_customer_onboarding(text,text) to authenticated;
grant execute on function public.complete_google_rider_onboarding(text,text,text,text,text,text) to authenticated;

-- Preserve the existing step-2 API and its signature. The private, transaction-
-- scoped context allows only this validated customer-to-pending transition;
-- it is not a client-settable flag and can never approve a rider.
create or replace function public.submit_step2_rider_application(p_vehicle_type text, p_vehicle_plate text)
returns text language plpgsql security definer set search_path = pg_catalog as $$
declare v_id text; v_role text; v_status text; v_complete boolean; v_profile_email text; v_email text;
begin
  if not deliveryboys_rider_guard.has_delivery_session() then
    raise exception 'Verified sign-in required' using errcode = '42501'; end if;
  if p_vehicle_type is null or p_vehicle_type not in ('motorcycle','car','van','truck')
    or p_vehicle_plate is null or length(trim(p_vehicle_plate)) not between 1 and 40 then
    raise exception 'Valid vehicle details required' using errcode = '22023';
  end if;
  select lower(trim(a.email)) into v_email from auth.users a where a.id = auth.uid();
  perform pg_advisory_xact_lock(hashtextextended('binding:' || auth.uid()::text || ':rider', 0));
  perform pg_advisory_xact_lock(hashtextextended('signup:rider:email:' || v_email, 0));
  select u.id, u.role, u.status, u.onboarding_completed, lower(trim(u.email))
    into v_id, v_role, v_status, v_complete, v_profile_email
    from public.users u where u.auth_user_id = auth.uid() for update;
  if not found then raise exception 'Linked profile required' using errcode = '42501'; end if;
  if v_complete is not true then raise exception 'Complete onboarding first' using errcode = '42501'; end if;
  if v_role <> 'customer' and not (v_role = 'rider' and v_status = 'pending') then
    raise exception 'This account cannot submit a rider application' using errcode = '42501';
  end if;
  if v_profile_email is distinct from v_email
     or exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = v_id)
     or exists(select 1 from public.users u where u.id <> v_id and u.role = 'rider' and lower(trim(u.email)) = v_email)
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b where b.app_user_id = v_id
       and (b.auth_user_id <> auth.uid() or b.app_role <> v_role or b.completed_at is null))
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b where b.auth_user_id = auth.uid()
       and b.app_role = 'rider' and b.app_user_id <> v_id)
     or exists(select 1 from deliveryboys_rider_guard.verification_current c where c.app_user_id = v_id and c.auth_user_id <> auth.uid()) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  insert into deliveryboys_rider_guard.transition_context(transaction_id, backend_pid, auth_user_id, app_user_id, action)
    values(txid_current(), pg_backend_pid(), auth.uid(), v_id, 'step2_application') on conflict do nothing;
  update public.users u set role = 'rider', status = 'pending', availability = 'offline', vehicle_type = p_vehicle_type,
    vehicle_plate = trim(p_vehicle_plate) where u.id = v_id and u.auth_user_id = auth.uid();
  delete from deliveryboys_rider_guard.transition_context c where c.transaction_id = txid_current()
    and c.backend_pid = pg_backend_pid() and c.auth_user_id = auth.uid() and c.app_user_id = v_id and c.action = 'step2_application';
  -- Keep the private role binding in sync with the validated transition so the
  -- linked rider can sign in again; never overwrite a conflicting binding.
  insert into deliveryboys_rider_guard.profile_bindings(app_user_id, auth_user_id, app_role, completed_at)
    values(v_id, auth.uid(), 'rider', clock_timestamp())
    on conflict (app_user_id) do update set app_role = 'rider';
  return 'pending';
end;
$$;
revoke all on function public.submit_step2_rider_application(text,text) from public, anon;
grant execute on function public.submit_step2_rider_application(text,text) to authenticated;

-- Rider and manager operations also require an allowed delivery session.
-- Password-setup links cannot be used as app, manager, verification or order sessions.
create or replace function deliveryboys_rider_guard.verified_manager()
returns boolean language sql stable set search_path = pg_catalog as $$
  select deliveryboys_rider_guard.has_delivery_session()
    and exists(select 1 from auth.users a where a.id = auth.uid()
      and lower(trim(a.email)) = 'support.deliveryboysgh@gmail.com');
$$;
create or replace function deliveryboys_rider_guard.verified_rider_id()
returns text language sql stable set search_path = pg_catalog as $$
  select u.id from public.users u
  left join deliveryboys_rider_guard.profile_bindings g on g.app_user_id = u.id
  left join deliveryboys_rider_guard.verification_current c on c.app_user_id = u.id
  where deliveryboys_rider_guard.has_delivery_session() and u.role = 'rider' and u.onboarding_completed
    and coalesce(u.status, 'pending') in ('pending', 'rejected', 'approved', 'suspended')
    and (u.auth_user_id = auth.uid() or (g.auth_user_id = auth.uid() and g.app_role = 'rider' and g.completed_at is not null))
    and (u.auth_user_id is null or u.auth_user_id = auth.uid())
    and (g.auth_user_id is null or g.auth_user_id = auth.uid())
    and (c.auth_user_id is null or c.auth_user_id = auth.uid())
    and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = u.id)
  order by (u.auth_user_id = auth.uid()) desc nulls last, u.created_at asc nulls last, u.id asc limit 1;
$$;
revoke all on function deliveryboys_rider_guard.has_verified_email() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.verified_manager() from public, anon, authenticated;
revoke all on function deliveryboys_rider_guard.verified_rider_id() from public, anon, authenticated;

-- Existing step-1 policies may call these helpers directly. In particular,
-- linking a profile during recovery must not turn that link into an app
-- identity, and a recovery token must not satisfy manager checks.
create or replace function public.my_user_id()
returns text language sql stable security definer set search_path = pg_catalog as $$
  select u.id from public.users u where u.auth_user_id = auth.uid()
    and deliveryboys_rider_guard.has_delivery_session()
    and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = u.id);
$$;
create or replace function public.is_manager()
returns boolean language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(deliveryboys_rider_guard.verified_manager(), false);
$$;
-- The previously deployed signup-name RPC also used confirmed email alone.
-- Keep its existing signature and eligible rows, but exclude setup sessions.
create or replace function public.save_signup_name(p_name text)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare v_name text := trim(p_name);
begin
  if not deliveryboys_rider_guard.has_delivery_session() then
    raise exception 'Verified sign-in required' using errcode = '42501';
  end if;
  if v_name is null or length(v_name) not between 1 and 120 then
    raise exception 'Name must be between 1 and 120 characters' using errcode = '22023';
  end if;
  update public.users u set name = v_name where u.auth_user_id = auth.uid()
    and (u.role = 'customer' or (u.role = 'rider' and u.status = 'pending'))
    and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = u.id);
  if not found then raise exception 'Eligible linked profile required' using errcode = '42501'; end if;
end;
$$;
revoke all on function public.save_signup_name(text) from public, anon, authenticated;
grant execute on function public.save_signup_name(text) to authenticated;

-- The old step-1 function could bind an unlinked profile merely by email.
-- This compatibility entry point may read an already-trusted link only; it
-- never creates or binds a manager or delivery profile.
create or replace function public.link_auth_user()
returns table(result text, user_id text) language plpgsql security definer set search_path = pg_catalog as $$
declare v_email text; v_id text; v_role text; v_count bigint;
begin
  if not deliveryboys_rider_guard.has_delivery_session() then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  select lower(trim(a.email)) into v_email from auth.users a where a.id = auth.uid();
  if v_email = 'support.deliveryboysgh@gmail.com' then
    if not deliveryboys_rider_guard.verified_manager() then raise exception 'Account needs review' using errcode = '42501'; end if;
    select count(*) into v_count from public.users u where u.role = 'manager' and lower(trim(u.email)) = v_email;
    if v_count <> 1 then raise exception 'Account needs review' using errcode = '42501'; end if;
    select u.id into v_id from public.users u where u.role = 'manager' and lower(trim(u.email)) = v_email for update;
    if not exists(select 1 from public.users u where u.id = v_id and u.auth_user_id = auth.uid())
       or exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = v_id)
       or exists(select 1 from public.users u where u.id <> v_id and u.auth_user_id = auth.uid()) then
      raise exception 'Account needs review' using errcode = '42501';
    end if;
    return query select 'linked'::text, v_id; return;
  end if;
  select count(*), min(u.id) into v_count, v_id from public.users u
    left join deliveryboys_rider_guard.profile_bindings b on b.app_user_id = u.id
    where u.role in ('customer','rider') and lower(trim(u.email)) = v_email and u.onboarding_completed
      and (u.auth_user_id = auth.uid() or (b.auth_user_id = auth.uid() and b.app_role = u.role and b.completed_at is not null))
      and (u.auth_user_id is null or u.auth_user_id = auth.uid())
      and (b.auth_user_id is null or b.auth_user_id = auth.uid())
      and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = u.id);
  if v_count <> 1 then raise exception 'Account needs review' using errcode = '42501'; end if;
  select u.role into v_role from public.users u where u.id = v_id;
  if exists(select 1 from public.users u where u.id <> v_id and u.role = v_role and
       (lower(trim(u.email)) = v_email or u.auth_user_id = auth.uid()))
     or exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l
       where l.app_user_id <> v_id and l.app_role = v_role and l.initial_email = v_email)
     or exists(select 1 from deliveryboys_rider_guard.profile_bindings b
       where b.app_user_id <> v_id and b.app_role = v_role and b.auth_user_id = auth.uid())
     or exists(select 1 from deliveryboys_rider_guard.verification_current c
       where c.app_user_id = v_id and c.auth_user_id <> auth.uid()) then
    raise exception 'Account needs review' using errcode = '42501';
  end if;
  return query select 'linked'::text, v_id;
end;
$$;
revoke all on function public.link_auth_user() from public, anon, authenticated;
grant execute on function public.link_auth_user() to authenticated;

-- The user trigger is intentionally invoker-security so its owner checks for
-- the narrow registration/transition exceptions remain meaningful. This
-- definer wrapper gives it only a boolean, without granting clients access to
-- auth.users, auth.identities, or the private schema. Anon/service-role writes
-- still evaluate false unless they carry a qualifying authenticated session.
create or replace function public.deliveryboys_is_verified_manager()
returns boolean language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(deliveryboys_rider_guard.verified_manager(), false);
$$;
revoke all on function public.deliveryboys_is_verified_manager() from public, anon, authenticated;
grant execute on function public.deliveryboys_is_verified_manager() to public;

-- These boolean helpers are public only so restrictive storage RLS policies
-- also work for anonymous and other roles. Unverified callers always get false.
-- Evidence is readable only by its uploading identity or the verified manager.
create or replace function public.rider_verification_can_upload(p_name text, p_owner_id text)
returns boolean language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(deliveryboys_rider_guard.verified_rider_id() is not null
    and p_owner_id = auth.uid()::text
    and p_name ~ ('^' || auth.uid()::text || '/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/(national-id|selfie)\.(jpg|png|webp)$'), false);
$$;
create or replace function public.rider_verification_can_read(p_name text, p_owner_id text)
returns boolean language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(deliveryboys_rider_guard.has_delivery_session() and (
    (p_owner_id = auth.uid()::text and split_part(p_name, '/', 1) = auth.uid()::text)
    or (deliveryboys_rider_guard.verified_manager() and exists(
      select 1 from deliveryboys_rider_guard.verification_current c
      join deliveryboys_rider_guard.verification_submissions s on s.id = c.submission_id
      where p_name in (s.national_id_path, s.selfie_path)))
  ), false);
$$;
grant execute on function public.rider_verification_can_upload(text,text) to public;
grant execute on function public.rider_verification_can_read(text,text) to public;

-- Recreate only this migration's own policy names on rerun. Restrictive
-- policies prevent an unrelated permissive wildcard policy from opening this
-- bucket or allowing client updates/deletion. Orphan and historical object
-- cleanup requires a separately reviewed trusted storage worker. A reviewed
-- rollback may install the quarantine policy; remove it only in this same
-- transaction when restoring these guarded policies. Separate restrictive
-- bucket policies stop ordinary clients making this bucket public, even if a
-- later unrelated permissive buckets policy allows broad writes.
drop policy if exists deliveryboys_pr8_bucket_isolate_insert on storage.buckets;
drop policy if exists deliveryboys_pr8_bucket_isolate_update on storage.buckets;
drop policy if exists deliveryboys_pr8_bucket_isolate_delete on storage.buckets;
create policy deliveryboys_pr8_bucket_isolate_insert on storage.buckets as restrictive for insert to public
  with check (id is distinct from 'rider-verification');
create policy deliveryboys_pr8_bucket_isolate_update on storage.buckets as restrictive for update to public
  using (id is distinct from 'rider-verification') with check (id is distinct from 'rider-verification');
create policy deliveryboys_pr8_bucket_isolate_delete on storage.buckets as restrictive for delete to public
  using (id is distinct from 'rider-verification');
drop policy if exists deliveryboys_pr8_verification_quarantine on storage.objects;
drop policy if exists deliveryboys_pr8_verification_insert on storage.objects;
drop policy if exists deliveryboys_pr8_verification_select on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_insert on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_select on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_update on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_delete on storage.objects;
create policy deliveryboys_pr8_verification_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'rider-verification' and public.rider_verification_can_upload(name, owner_id));
create policy deliveryboys_pr8_verification_select on storage.objects for select to authenticated
  using (bucket_id = 'rider-verification' and public.rider_verification_can_read(name, owner_id));
create policy deliveryboys_pr8_verification_isolate_insert on storage.objects as restrictive for insert to public
  with check (bucket_id is distinct from 'rider-verification' or public.rider_verification_can_upload(name, owner_id));
create policy deliveryboys_pr8_verification_isolate_select on storage.objects as restrictive for select to public
  using (bucket_id is distinct from 'rider-verification' or public.rider_verification_can_read(name, owner_id));
create policy deliveryboys_pr8_verification_isolate_update on storage.objects as restrictive for update to public
  using (bucket_id is distinct from 'rider-verification') with check (bucket_id is distinct from 'rider-verification');
create policy deliveryboys_pr8_verification_isolate_delete on storage.objects as restrictive for delete to public
  using (bucket_id is distinct from 'rider-verification');

-- A preflight prevents uploads under an unrelated/stale Auth session. The
-- caller-supplied ID is only compared with the server-derived linked rider.
create or replace function public.prepare_rider_verification(p_expected_rider_id text)
returns text language plpgsql security definer set search_path = pg_catalog as $$
begin
  if deliveryboys_rider_guard.verified_rider_id() is distinct from p_expected_rider_id
     or p_expected_rider_id is null then
    raise exception 'Verified rider sign-in required for this account' using errcode = '42501';
  end if;
  return auth.uid()::text;
end;
$$;

-- Only the submitting identity or the verified support manager can discover
-- current private evidence paths. Signed URLs are short-lived bearer tokens;
-- they are never stored on public.users or in the persisted app session.
create or replace function public.rider_verification_documents(p_rider_id text)
returns table(national_id_path text, selfie_path text)
language plpgsql stable security definer set search_path = pg_catalog as $$
begin
  if not deliveryboys_rider_guard.has_delivery_session() or not coalesce((
      deliveryboys_rider_guard.verified_manager()
      or deliveryboys_rider_guard.verified_rider_id() = p_rider_id
      or exists(select 1 from deliveryboys_rider_guard.verification_current c
        where c.app_user_id = p_rider_id and c.auth_user_id = auth.uid())
    ), false) then raise exception 'Verified rider or manager sign-in required' using errcode = '42501'; end if;
  return query select s.national_id_path, s.selfie_path
    from deliveryboys_rider_guard.verification_current c
    join deliveryboys_rider_guard.verification_submissions s on s.id = c.submission_id
    where c.app_user_id = p_rider_id;
end;
$$;

-- Retain the earlier step-1 compatibility RPC for clients that already use it.
-- It never creates or links a manager and still requires the existing link.
-- The current manager screen instead uses my_manager_identity below.
create or replace function public.my_step1_manager_identity()
returns table(app_user_id text, app_role text) language sql stable security definer set search_path = pg_catalog as $$
  select u.id, 'manager'::text from public.users u
    where u.auth_user_id = auth.uid() and u.role = 'manager' and deliveryboys_rider_guard.verified_manager()
      and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = u.id);
$$;

-- Dashboard login resolves exactly one already-linked support manager profile
-- after verifying the session. It never creates or links a profile, chooses
-- among duplicates, or opens an unlinked/held or differently linked row.
-- The support Auth email establishes manager authority independently; it
-- does not prove ownership of an unlinked application profile.
create or replace function public.my_manager_identity()
returns table(app_user_id text, auth_user_id uuid) language sql stable security definer set search_path = pg_catalog as $$
  with candidates as (
    select u.id, u.auth_user_id, u.onboarding_completed from public.users u
    where u.role = 'manager' and lower(trim(u.email)) = 'support.deliveryboysgh@gmail.com'
  )
  select c.id, auth.uid() from candidates c
    where deliveryboys_rider_guard.verified_manager()
      and (select count(*) from candidates) = 1
      and c.onboarding_completed
      and c.auth_user_id = auth.uid()
      and not exists(select 1 from deliveryboys_rider_guard.legacy_profile_emails l where l.app_user_id = c.id);
$$;

-- This RPC intentionally serves only the small, separately chosen public-facing
-- profile photo, on demand. It cannot return ID/selfie evidence or their paths.
create or replace function public.rider_public_profile_photo(p_rider_id text)
returns text language sql stable security definer set search_path = pg_catalog as $$
  select 'data:image/jpeg;base64,' || replace(encode(p.jpeg, 'base64'), E'\n', '')
    from deliveryboys_rider_guard.rider_profile_photos p join public.users u on u.id = p.app_user_id
    where u.id = p_rider_id and u.role = 'rider' and u.photo_url = 'rider-profile-photo:v1:' || p.revision::text;
$$;

-- The replacement is committed atomically with private references and the
-- pending/offline state. Fresh object IDs/paths, ETags, creation times, owner,
-- metadata and upload batch are checked server-side. Object ETags are backend
-- metadata, not a cryptographic image/content or identity validation service.
create or replace function public.submit_rider_verification(
  p_expected_rider_id text, p_national_id_path text, p_selfie_path text, p_profile_data_url text
) returns setof public.users language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_rider public.users%rowtype;
  v_id_object storage.objects%rowtype;
  v_selfie_object storage.objects%rowtype;
  v_last_submit timestamptz;
  v_id_etag text;
  v_selfie_etag text;
  v_jpeg bytea;
  v_submission uuid := gen_random_uuid();
begin
  perform public.prepare_rider_verification(p_expected_rider_id);
  select * into v_rider from public.users u where u.id = p_expected_rider_id for update;
  if not found or deliveryboys_rider_guard.verified_rider_id() is distinct from v_rider.id then
    raise exception 'Verified rider sign-in required for this account' using errcode = '42501';
  end if;
  -- Retry after a lost response: return the already-pending row without any
  -- write. Once a manager changes the status, old files cannot reset it.
  if v_rider.status = 'pending' and v_rider.availability = 'offline' and exists(
    select 1 from deliveryboys_rider_guard.verification_current c
    join deliveryboys_rider_guard.verification_submissions s on s.id = c.submission_id
    where c.app_user_id = v_rider.id and c.auth_user_id = auth.uid()
      and s.national_id_path = p_national_id_path and s.selfie_path = p_selfie_path
  ) then return next v_rider; return; end if;
  if p_national_id_path is null or p_selfie_path is null or p_national_id_path = p_selfie_path
     or not public.rider_verification_can_upload(p_national_id_path, auth.uid()::text)
     or not public.rider_verification_can_upload(p_selfie_path, auth.uid()::text)
     or split_part(p_national_id_path, '/', 2) <> split_part(p_selfie_path, '/', 2)
     or split_part(p_national_id_path, '/', 3) !~ '^national-id\.(jpg|png|webp)$'
     or split_part(p_selfie_path, '/', 3) !~ '^selfie\.(jpg|png|webp)$' then
    raise exception 'New verification images are required' using errcode = '22023';
  end if;

  select * into v_id_object from storage.objects o
    where o.bucket_id = 'rider-verification' and o.name = p_national_id_path
      and o.archived_at is null and not o.is_delete_marker for update;
  if not found or v_id_object.owner_id is distinct from auth.uid()::text then
    raise exception 'Caller-owned national ID upload required' using errcode = '22023';
  end if;
  select * into v_selfie_object from storage.objects o
    where o.bucket_id = 'rider-verification' and o.name = p_selfie_path
      and o.archived_at is null and not o.is_delete_marker for update;
  if not found or v_selfie_object.owner_id is distinct from auth.uid()::text then
    raise exception 'Caller-owned selfie upload required' using errcode = '22023';
  end if;
  if coalesce(v_id_object.metadata->>'size', '') !~ '^[0-9]{1,8}$'
     or coalesce(v_selfie_object.metadata->>'size', '') !~ '^[0-9]{1,8}$' then
    raise exception 'Valid verification upload metadata required' using errcode = '22023';
  end if;
  if (v_id_object.metadata->>'size')::bigint not between 1 and 10485760
     or (v_selfie_object.metadata->>'size')::bigint not between 1 and 10485760
     or not coalesce(((v_id_object.name ~ '\.jpg$' and v_id_object.metadata->>'mimetype' = 'image/jpeg')
       or (v_id_object.name ~ '\.png$' and v_id_object.metadata->>'mimetype' = 'image/png')
       or (v_id_object.name ~ '\.webp$' and v_id_object.metadata->>'mimetype' = 'image/webp')), false)
     or not coalesce(((v_selfie_object.name ~ '\.jpg$' and v_selfie_object.metadata->>'mimetype' = 'image/jpeg')
       or (v_selfie_object.name ~ '\.png$' and v_selfie_object.metadata->>'mimetype' = 'image/png')
       or (v_selfie_object.name ~ '\.webp$' and v_selfie_object.metadata->>'mimetype' = 'image/webp')), false) then
    raise exception 'Valid verification upload metadata required' using errcode = '22023';
  end if;
  v_id_etag := nullif(trim(v_id_object.metadata->>'eTag'), '');
  v_selfie_etag := nullif(trim(v_selfie_object.metadata->>'eTag'), '');
  if v_id_etag is null or v_selfie_etag is null or length(v_id_etag) > 256 or length(v_selfie_etag) > 256
     or v_id_etag = v_selfie_etag or exists(select 1 from deliveryboys_rider_guard.verification_used_objects o
       where o.object_id in (v_id_object.id, v_selfie_object.id)
         or o.path in (p_national_id_path, p_selfie_path)
         or (o.auth_user_id = auth.uid() and o.etag in (v_id_etag, v_selfie_etag))) then
    raise exception 'New verification images are required' using errcode = '22023';
  end if;
  select s.submitted_at into v_last_submit from deliveryboys_rider_guard.verification_current c
    join deliveryboys_rider_guard.verification_submissions s on s.id = c.submission_id
    where c.app_user_id = v_rider.id;
  if v_id_object.created_at is null or v_selfie_object.created_at is null
     or (v_last_submit is not null and (v_id_object.created_at <= v_last_submit or v_selfie_object.created_at <= v_last_submit)) then
    raise exception 'New verification images are required' using errcode = '22023';
  end if;

  if p_profile_data_url is null or length(p_profile_data_url) > 350000
     or p_profile_data_url !~ '^data:image/jpeg;base64,[A-Za-z0-9+/]+={0,2}$' then
    raise exception 'A valid profile photo is required' using errcode = '22023';
  end if;
  begin
    v_jpeg := decode(substr(p_profile_data_url, length('data:image/jpeg;base64,') + 1), 'base64');
  exception when others then
    raise exception 'A valid profile photo is required' using errcode = '22023';
  end;
  if octet_length(v_jpeg) not between 5 and 262144 then
    raise exception 'A valid profile photo is required' using errcode = '22023';
  end if;
  if get_byte(v_jpeg, 0) <> 255 or get_byte(v_jpeg, 1) <> 216 or get_byte(v_jpeg, 2) <> 255
     or get_byte(v_jpeg, octet_length(v_jpeg) - 2) <> 255 or get_byte(v_jpeg, octet_length(v_jpeg) - 1) <> 217 then
    raise exception 'A valid profile photo is required' using errcode = '22023';
  end if;

  insert into deliveryboys_rider_guard.verification_submissions(id, app_user_id, auth_user_id, national_id_path, selfie_path)
    values(v_submission, v_rider.id, auth.uid(), p_national_id_path, p_selfie_path);
  insert into deliveryboys_rider_guard.verification_used_objects(object_id, path, auth_user_id, etag, submission_id)
    values(v_id_object.id, p_national_id_path, auth.uid(), v_id_etag, v_submission),
          (v_selfie_object.id, p_selfie_path, auth.uid(), v_selfie_etag, v_submission);
  insert into deliveryboys_rider_guard.verification_current(app_user_id, auth_user_id, submission_id)
    values(v_rider.id, auth.uid(), v_submission)
    on conflict (app_user_id) do update set auth_user_id = excluded.auth_user_id, submission_id = excluded.submission_id;
  insert into deliveryboys_rider_guard.rider_profile_photos(app_user_id, revision, jpeg)
    values(v_rider.id, v_submission, v_jpeg)
    on conflict (app_user_id) do update set revision = excluded.revision, jpeg = excluded.jpeg;
  insert into deliveryboys_rider_guard.transition_context(transaction_id, backend_pid, auth_user_id, app_user_id, action)
    values(txid_current(), pg_backend_pid(), auth.uid(), v_rider.id, 'verification_submission') on conflict do nothing;
  update public.users u set status = 'pending', availability = 'offline', national_id_url = null, selfie_url = null,
    photo_url = 'rider-profile-photo:v1:' || v_submission::text, updated_at = clock_timestamp()
    where u.id = v_rider.id returning * into v_rider;
  delete from deliveryboys_rider_guard.transition_context c where c.transaction_id = txid_current()
    and c.backend_pid = pg_backend_pid() and c.auth_user_id = auth.uid() and c.app_user_id = v_rider.id and c.action = 'verification_submission';
  return next v_rider;
end;
$$;
revoke all on function public.prepare_rider_verification(text) from public, anon, authenticated;
revoke all on function public.rider_verification_documents(text) from public, anon, authenticated;
revoke all on function public.my_step1_manager_identity() from public, anon, authenticated;
revoke all on function public.my_manager_identity() from public, anon, authenticated;
revoke all on function public.rider_public_profile_photo(text) from public, anon, authenticated;
revoke all on function public.submit_rider_verification(text,text,text,text) from public, anon, authenticated;
grant execute on function public.prepare_rider_verification(text) to authenticated;
grant execute on function public.rider_verification_documents(text) to authenticated;
grant execute on function public.my_step1_manager_identity() to authenticated;
grant execute on function public.my_manager_identity() to authenticated;
grant execute on function public.submit_rider_verification(text,text,text,text) to authenticated;
grant execute on function public.rider_public_profile_photo(text) to anon, authenticated;

-- Invoker trigger: direct API requests have their actual database role. A
-- manager session may review approval. The narrow non-manager exceptions are
-- the validated step-2 transition and verified document resubmission above.
create or replace function deliveryboys_rider_guard.guard_user_fields()
returns trigger language plpgsql set search_path = pg_catalog as $$
declare
  v_manager boolean := public.deliveryboys_is_verified_manager();
  v_registration_owner name;
  v_transition_owner name;
  v_allowed boolean := false;
  v_verification_allowed boolean := false;
  v_new jsonb := to_jsonb(new);
  v_old jsonb;
begin
  if tg_op = 'INSERT' then
    if new.selfie_url is not null then
      raise exception 'Selfie evidence must be stored privately' using errcode = '42501';
    end if;
    if coalesce(new.photo_url, '') like 'rider-profile-photo:v1:%' then
      raise exception 'Private verification requires a server submission' using errcode = '42501';
    end if;
    if not v_manager then
      select pg_get_userbyid(p.proowner) into v_registration_owner from pg_proc p
        where p.oid = 'public.register_direct_customer(text,text,text)'::regprocedure;
      if v_registration_owner in ('anon', 'authenticated', 'service_role')
         or current_user is distinct from v_registration_owner then
        raise exception 'Use a server registration operation' using errcode = '42501';
      end if;
      if new.role not in ('customer', 'rider') or
         (new.role = 'rider' and (new.status is distinct from 'pending' or new.availability is distinct from 'offline')) then
        raise exception 'Only a customer or pending offline rider can be registered' using errcode = '42501';
      end if;
    end if;
    if new.role = 'rider' and (new.status is distinct from 'approved' or not new.onboarding_completed)
       and new.availability in ('online', 'busy') then
      raise exception 'Rider approval required for availability; complete onboarding first' using errcode = '42501';
    end if;
  else
    v_old := to_jsonb(old);
    if auth.uid() is not null and old.role = 'rider' and new.role = 'rider'
       and new.status = 'pending' and new.availability = 'offline'
       and new.auth_user_id is not distinct from old.auth_user_id
       and new.onboarding_completed is not distinct from old.onboarding_completed
       and new.verified is not distinct from old.verified
       and v_new->'approved' is not distinct from v_old->'approved'
       and v_new->'approval_status' is not distinct from v_old->'approval_status'
       and v_new->'approved_at' is not distinct from v_old->'approved_at'
       and v_new->'approved_by' is not distinct from v_old->'approved_by' then
      select pg_get_userbyid(p.proowner) into v_transition_owner from pg_proc p
        where p.oid = 'public.submit_rider_verification(text,text,text,text)'::regprocedure;
      if v_transition_owner not in ('anon', 'authenticated', 'service_role') and current_user = v_transition_owner then
        select exists(select 1 from deliveryboys_rider_guard.transition_context c
          where c.transaction_id = txid_current() and c.backend_pid = pg_backend_pid()
            and c.auth_user_id = auth.uid() and c.app_user_id = old.id and c.action = 'verification_submission') into v_verification_allowed;
      end if;
    end if;
    -- Do not let the currently permissive users policy turn the compatibility
    -- column into a public selfie reference. A manager or the validated submit
    -- can clear a pre-existing value, but clients cannot write a new one.
    if new.selfie_url is distinct from old.selfie_url
       and not (new.selfie_url is null and (v_verification_allowed or v_manager)) then
      raise exception 'Selfie evidence must be stored privately' using errcode = '42501';
    end if;
    -- The photo marker is also a submission revision. Do not let an open users
    -- policy forge or roll it back, or replace the cleared legacy ID URL after
    -- a private submission. The manager UI can use it for a conditional review.
    if (coalesce(old.photo_url, '') like 'rider-profile-photo:v1:%' or coalesce(new.photo_url, '') like 'rider-profile-photo:v1:%')
       and (new.photo_url is distinct from old.photo_url or new.national_id_url is distinct from old.national_id_url)
       and not v_verification_allowed then
      raise exception 'Private verification requires a server submission' using errcode = '42501';
    end if;
    if not v_manager and (new.role is distinct from old.role or new.status is distinct from old.status
       or new.verified is distinct from old.verified
       or v_new->'approved' is distinct from v_old->'approved'
       or v_new->'approval_status' is distinct from v_old->'approval_status'
       or v_new->'approved_at' is distinct from v_old->'approved_at'
       or v_new->'approved_by' is distinct from v_old->'approved_by') then
      -- Neither exception approves or changes an approval field. They each
      -- require their own private, transaction-scoped server context.
      v_allowed := v_verification_allowed;
      if not v_allowed and auth.uid() is not null and old.auth_user_id = auth.uid() and new.auth_user_id = old.auth_user_id
         and old.role = 'customer' and new.role = 'rider' and new.status = 'pending'
         and new.verified is not distinct from old.verified
         and new.onboarding_completed is not distinct from old.onboarding_completed
         and v_new->'approved' is not distinct from v_old->'approved'
         and v_new->'approval_status' is not distinct from v_old->'approval_status'
         and v_new->'approved_at' is not distinct from v_old->'approved_at'
         and v_new->'approved_by' is not distinct from v_old->'approved_by' then
        select pg_get_userbyid(p.proowner) into v_transition_owner from pg_proc p
          where p.oid = 'public.submit_step2_rider_application(text,text)'::regprocedure;
        if v_transition_owner not in ('anon', 'authenticated', 'service_role') and current_user = v_transition_owner then
          select exists(select 1 from deliveryboys_rider_guard.transition_context c
            where c.transaction_id = txid_current() and c.backend_pid = pg_backend_pid()
              and c.auth_user_id = auth.uid() and c.app_user_id = old.id and c.action = 'step2_application') into v_allowed;
        end if;
      end if;
      if not v_allowed then raise exception 'Role and approval fields require a manager' using errcode = '42501'; end if;
    end if;
    if not v_manager and new.onboarding_completed is distinct from old.onboarding_completed then
      v_allowed := false;
      if auth.uid() is not null and old.onboarding_completed = false and new.onboarding_completed = true
         and new.role is not distinct from old.role and new.status is not distinct from old.status
         and new.verified is not distinct from old.verified then
        select pg_get_userbyid(p.proowner) into v_transition_owner from pg_proc p
          where p.oid = 'public.complete_google_customer_onboarding(text,text)'::regprocedure;
        if v_transition_owner not in ('anon', 'authenticated', 'service_role') and current_user = v_transition_owner then
          select exists(select 1 from deliveryboys_rider_guard.transition_context c
            where c.transaction_id = txid_current() and c.backend_pid = pg_backend_pid()
              and c.auth_user_id = auth.uid() and c.app_user_id = old.id and c.action = 'google_onboarding') into v_allowed;
        end if;
      end if;
      if not v_allowed then raise exception 'Onboarding completion requires a server operation' using errcode = '42501'; end if;
    end if;
    -- Unrelated edits to historical pending/online rows remain possible; an
    -- attempted availability or approval change cannot newly leave that state.
    if new.role = 'rider' and (new.status is distinct from 'approved' or not new.onboarding_completed)
       and new.availability in ('online', 'busy')
       and (new.availability is distinct from old.availability or new.status is distinct from old.status
            or new.role is distinct from old.role or new.onboarding_completed is distinct from old.onboarding_completed) then
      raise exception 'Rider approval required for availability; complete onboarding first' using errcode = '42501';
    end if;
  end if;
  if new.role = 'rider' and new.status = 'approved' and not new.onboarding_completed then
    raise exception 'Rider must complete onboarding before approval' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function deliveryboys_rider_guard.guard_user_fields() from public, anon, authenticated;
create or replace trigger rider_server_guard_users before insert or update on public.users
for each row execute function deliveryboys_rider_guard.guard_user_fields();

-- The identity and rider are determined by the verified Auth email, not by an
-- ID/name supplied by the client. Legacy duplicate rows use the same stable
-- ordering as the app. The rider and order row locks serialize concurrent
-- suspension/offline transitions and first-come-first-served acceptance.
create or replace function public.accept_delivery_order(p_order_id uuid)
returns public.orders language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_rider_id text;
  v_rider public.users%rowtype;
  v_order public.orders%rowtype;
  v_accepted bigint;
begin
  v_rider_id := deliveryboys_rider_guard.verified_rider_id();
  if v_rider_id is null then raise exception 'Verified sign-in and matching rider account required to accept orders' using errcode = '42501'; end if;
  select * into v_rider from public.users u where u.id = v_rider_id and u.role = 'rider' for update;
  if not found then raise exception 'Matching rider account required' using errcode = '42501'; end if;
  if v_rider.status is distinct from 'approved' then raise exception 'Rider approval required' using errcode = '42501'; end if;
  if not v_rider.onboarding_completed then raise exception 'Complete onboarding first' using errcode = '42501'; end if;
  if v_rider.availability is distinct from 'online' then raise exception 'Rider must be online' using errcode = '42501'; end if;

  select * into v_order from public.orders o where o.id = p_order_id for update;
  if not found or v_order.status is distinct from 'pending' or v_order.rider_id is not null then
    raise exception 'Order is no longer available' using errcode = '22023';
  end if;
  v_accepted := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  update public.orders o set rider_id = v_rider.id, rider_name = v_rider.name, status = 'accepted',
    pickup = coalesce(o.pickup, '{}'::jsonb) || jsonb_build_object('acceptedAt', v_accepted), updated_at = clock_timestamp()
    where o.id = p_order_id returning * into v_order;
  return v_order;
end;
$$;
revoke all on function public.accept_delivery_order(uuid) from public, anon, authenticated;
grant execute on function public.accept_delivery_order(uuid) to authenticated;

-- Prevent the existing open orders policies from bypassing the RPC for new
-- assignments. Previously assigned orders can still advance their lifecycle.
-- Trusted database-owner/other SECURITY DEFINER code can still bypass this;
-- policies still permit other order mutations and must be addressed in step 3.
create or replace function deliveryboys_rider_guard.guard_order_assignment()
returns trigger language plpgsql set search_path = pg_catalog as $$
declare v_assignment boolean; v_accept_owner name;
begin
  if tg_op = 'INSERT' then
    v_assignment := new.rider_id is not null or new.rider_name is not null
      or new.status in ('accepted', 'picked_up', 'in_transit', 'delivered');
  else
    v_assignment := new.rider_id is distinct from old.rider_id
      or new.rider_name is distinct from old.rider_name
      or (new.status = 'accepted' and old.status is distinct from 'accepted')
      or (new.status in ('picked_up', 'in_transit', 'delivered') and
          (old.rider_id is null or old.status in ('pending', 'cancelled')));
  end if;
  if v_assignment then
    select pg_get_userbyid(p.proowner) into v_accept_owner from pg_proc p
      where p.oid = 'public.accept_delivery_order(uuid)'::regprocedure;
    if v_accept_owner in ('anon', 'authenticated', 'service_role') or current_user is distinct from v_accept_owner then
      raise exception 'Use the server order acceptance operation' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function deliveryboys_rider_guard.guard_order_assignment() from public, anon, authenticated;
create or replace trigger rider_server_guard_orders before insert or update on public.orders
for each row execute function deliveryboys_rider_guard.guard_order_assignment();

commit;
