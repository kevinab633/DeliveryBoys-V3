# Rollback SQL — draft, not applied

**No rollback, live SQL or data deletion is approved.** Historical examples
below are retained for reference only, including an old manager-row `DELETE`;
do not execute them under the current no-deletes instruction. The PR #8
proposal at the end retains its profile quarantine.

`supabase/drafts/20261130_identity_policy_draft.sql` is **not ready for deployment**. The following reverses its policy/function changes only, assuming the verified live policy inventory has not otherwise changed. It intentionally restores public access and is **insecure**; use only in a controlled rollback window with the matching older app. It does not restore any data and does not undo the separate identity foundation. Review grants, dependencies, and current policies immediately before any use.

```sql
begin;
drop policy "deliveryboys linked user read" on public.users;
drop policy "deliveryboys participant order read" on public.orders;
create policy "Allow all access to users" on public.users as permissive for all to public using (true) with check (true);
create policy "anyone can create an order" on public.orders as permissive for insert to public with check (true);
create policy "anyone can update an order" on public.orders as permissive for update to public using (true);
create policy "anyone can view orders" on public.orders as permissive for select to public using (true);
drop function public.deliveryboys_draft_user_read(text);
drop function public.deliveryboys_draft_order_read(text,text);
commit;
```

No identity foundation or profile-function migration has been finalized; rollback SQL for those will be needed before they are eligible for deployment.

## Step 1 identity-link rollback (column retained)

Run only if the corresponding step 1 migration was applied. This disables the
link-write guard and removes its functions but **never drops the column** or
its existing links. Until the guard is restored, the existing public users
policy permits clients to change `auth_user_id`; do not use that column for
authorization during this rollback state.

```sql
begin;
drop trigger if exists guard_auth_user_link on public.users;
drop function if exists public.link_auth_user();
drop function if exists public.my_user_id();
drop function if exists public.is_manager();
drop function if exists public.guard_auth_user_link();
commit;
```

## Step 2 rider-application rollback (applied to LIVE)

Rollback removes the application function but retains the private schema and
application table and all submitted data. A future migration must explicitly
handle the retained table before recreating it. No rows are deleted.

```sql
drop function if exists public.submit_step2_rider_application(text,text);
```

## Manager authentication limitation

The current LIVE `is_manager()` checks the email and provider in the session
token. The provider in account metadata alone does not establish that the
current session used Google: a linked account may also have a password session.
Step 3 must strengthen this with a server-verified session authentication
method, and test Google and password sessions for the same linked account.
The unapplied PR #8 migration replaces `public.is_manager()` with the
support-account AMR check and gates `my_user_id()` on a delivery session, but
it cannot fix the provider-specific AMR limitation noted in the handoff. Do
not treat either the current function or the UI as complete authorization.

## Historical owner manager row rollback (not authorized)

The old example below deletes the inserted manager row. The current instruction
prohibits deletes, so it must not be run. It is retained only as historical
handoff context, not as a proposed action.

```sql
delete from public.users where id = md5('deliveryboys-owner-manager-step2-20261201');
```

## Owner-specific link function rollback

The following is the pre-change definition returned by `pg_get_functiondef` on LIVE:

```sql
CREATE OR REPLACE FUNCTION public.link_auth_user()
 RETURNS TABLE(result text, user_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_auth_id uuid := auth.uid();
  v_email text;
  v_name text;
  v_id text;
  v_count bigint;
begin
  if v_auth_id is null then raise exception 'Sign in required' using errcode='42501'; end if;
  select lower(trim(a.email)), coalesce(nullif(trim(a.raw_user_meta_data->>'full_name'),''), split_part(a.email,'@',1))
    into v_email, v_name from auth.users a
    where a.id=v_auth_id and a.email_confirmed_at is not null;
  if v_email is null or v_email='' then raise exception 'Verified email required' using errcode='42501'; end if;
  -- Serialize this function's concurrent attempts for the same login/email.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_auth_id::text,0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_email,1));
  select u.id into v_id from public.users u where u.auth_user_id=v_auth_id;
  if v_id is not null then return query select 'linked'::text,v_id; return; end if;
  select count(*) into v_count from public.users u where lower(trim(u.email))=v_email;
  if v_count > 1 then return query select 'account needs review'::text,null::text; return; end if;
  if v_count = 1 then
    select u.id into v_id from public.users u where lower(trim(u.email))=v_email for update;
    if exists(select 1 from public.users u where u.id=v_id and u.auth_user_id is not null) then
      return query select 'account needs review'::text,null::text; return;
    end if;
    update public.users u set auth_user_id=v_auth_id where u.id=v_id and u.auth_user_id is null and lower(trim(u.email))=v_email;
    if not found then return query select 'account needs review'::text,null::text; return; end if;
  else
    v_id := pg_catalog.gen_random_uuid()::text;
    insert into public.users(id,role,name,email,verified,auth_user_id)
      values(v_id,'customer',left(v_name,120),v_email,true,v_auth_id);
  end if;
  return query select 'linked'::text,v_id;
end;
$function$
```

## Rider application role function rollback

The exact definition returned by `pg_get_functiondef` before the role-function replacement follows. Restoring it does not revert any users rows already changed by the new function; review those rows separately without deleting data.

```sql
CREATE OR REPLACE FUNCTION public.submit_step2_rider_application(p_vehicle_type text, p_vehicle_plate text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare v_user_id text; v_status text;
begin
  if auth.uid() is null or not exists (
    select 1 from auth.users a where a.id=auth.uid() and a.email_confirmed_at is not null
  ) then raise exception 'Verified sign-in required' using errcode='42501'; end if;
  if p_vehicle_type is null or p_vehicle_type not in ('motorcycle','car','van','truck')
    or p_vehicle_plate is null or length(trim(p_vehicle_plate)) not between 1 and 40 then
    raise exception 'Valid vehicle details required' using errcode='22023';
  end if;
  select u.id into v_user_id from public.users u where u.auth_user_id=auth.uid();
  if v_user_id is null then raise exception 'Linked profile required' using errcode='42501'; end if;
  insert into deliveryboys_private.step2_rider_applications(auth_user_id,app_user_id,vehicle_type,vehicle_plate)
    values(auth.uid(),v_user_id,p_vehicle_type,trim(p_vehicle_plate))
    on conflict(auth_user_id) do nothing;
  select a.status into v_status from deliveryboys_private.step2_rider_applications a where a.auth_user_id=auth.uid();
  return v_status;
end;
$function$
```

## Signup name function rollback (LIVE pre-apply state)

Before applying `supabase/drafts/20261205_signup_name.sql`, a read-only LIVE
catalog check found no `public.save_signup_name` function. If rollback is
approved, remove only the new function. This does not undo names already saved
and does not drop any column, table, or policy.

```sql
drop function if exists public.save_signup_name(text);
```

## PR #8 rider server guard rollback (not applied)

`supabase/migrations/20261130000300_rider_server_guard.sql` has **not** been
applied by this PR. Before any owner-approved deployment or rollback, verify
that these function/trigger names are still the ones installed by this
migration and that no later release depends on them. Existing users/orders
policies, the `auth_user_id` link guard, and user/order data are left untouched.
The additive `onboarding_completed` and `selfie_url` columns, private tables,
Auth accounts and private bucket/objects are retained. The previous step-2
function definition is restored. Delivery identity and setup RPCs are removed;
Auth accounts/passwords and established bindings are not undone.
The strengthened `is_manager`, `my_user_id`, `link_auth_user` and
`save_signup_name`, their session helpers, the private hold inventory and the
public-profile/private-binding hold triggers remain as a **profile quarantine**.
The private recovery continuity pins are retained as data for any later
reviewed reapplication; the setup and pin-preparation RPCs are removed.
The hold inventory and guards prevent automatic binding of held profiles after
rollback; they do not prevent Supabase Auth account creation or automatic
provider linking. This is not a complete application rollback. The restored
step-2 function accepts a
confirmed-email session without checking its method, so it must not be used as
proof that recovery sessions are isolated. Plan identity recovery and a
matching client rollout separately.

The rollback **quarantines** the retained bucket using a restrictive policy,
even if some unrelated storage policy allows broad access. It retains the three
`deliveryboys_pr8_bucket_isolate_*` bucket mutation policies so ordinary clients
cannot make it public, and removes the verification RPCs and their normal
object policies; neither riders nor managers can access the retained documents
until a reviewed recovery restores access. Trusted owner/service roles may bypass
RLS. The public *profile-photo-only* RPC
and its small JPEG table are retained for the new client; older clients do not
understand new `photo_url` markers, so coordinate a photo recovery or keep a
compatible client. Never make the evidence bucket public to restore photos.
The migration removes the quarantine policy when it is safely reapplied.

Removing these protections restores the old, insecure direct-write behavior,
including the ability to put data in the publicly readable `selfie_url` column.
Disable old verification uploads until a privacy-safe recovery is ready. The
updated app's manager sign-in, onboarding, registration, verification and
acceptance RPC calls will fail closed; coordinate rollback with the matching
client. Incomplete profiles, bound identities, uploaded images and retained
photo markers need an owner-reviewed recovery plan. The following is a review
note, **not an instruction to run against live without the owner's explicit
authorization**:

```sql
begin;
-- Keep the bucket private and inaccessible even in the presence of wildcard
-- storage policies. The bucket mutation restrictions are retained. This
-- object quarantine is removed by a reviewed reapplication.
drop policy if exists deliveryboys_pr8_verification_quarantine on storage.objects;
create policy deliveryboys_pr8_verification_quarantine on storage.objects as restrictive for all to public
  using (bucket_id is distinct from 'rider-verification')
  with check (bucket_id is distinct from 'rider-verification');
drop policy if exists deliveryboys_pr8_verification_insert on storage.objects;
drop policy if exists deliveryboys_pr8_verification_select on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_insert on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_select on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_update on storage.objects;
drop policy if exists deliveryboys_pr8_verification_isolate_delete on storage.objects;

drop trigger if exists rider_server_guard_orders on public.orders;
drop trigger if exists rider_server_guard_users on public.users;
drop function if exists deliveryboys_rider_guard.guard_order_assignment();
drop function if exists deliveryboys_rider_guard.guard_user_fields();
drop function if exists public.submit_rider_verification(text,text,text,text);
drop function if exists public.prepare_rider_verification(text);
drop function if exists public.rider_verification_documents(text);
drop function if exists public.my_step1_manager_identity();
drop function if exists public.my_manager_identity();
drop function if exists public.deliveryboys_is_verified_manager();
drop function if exists public.rider_verification_can_upload(text,text);
drop function if exists public.rider_verification_can_read(text,text);
-- Keep public.rider_public_profile_photo and its private photo table for new clients.
drop function if exists public.accept_delivery_order(uuid);
drop function if exists public.resolve_delivery_identity(text);
drop function if exists public.password_registration_identity();
drop function if exists public.password_setup_identity(text);
drop function if exists public.signup_confirmation_identity();
drop function if exists public.prepare_password_recovery(text,text);
drop function if exists public.password_setup_action(text,text);
drop function if exists public.complete_google_rider_onboarding(text,text,text,text,text,text);
drop function if exists public.complete_google_customer_onboarding(text,text);
drop function if exists public.begin_google_rider_onboarding();
drop function if exists public.begin_google_customer_onboarding();
drop function if exists public.register_direct_rider(text,text,text,text,text,text,text);
drop function if exists public.register_direct_customer(text,text,text);
drop function if exists deliveryboys_rider_guard.complete_google_onboarding(text,text,text,text,text,text,text);
drop function if exists deliveryboys_rider_guard.begin_google_onboarding(text);
drop function if exists deliveryboys_rider_guard.google_email();
drop function if exists deliveryboys_rider_guard.register_profile(text,text,text,text,text,text,text,text);

-- Definition observed on live before this proposed migration.
create or replace function public.submit_step2_rider_application(p_vehicle_type text, p_vehicle_plate text)
returns text language plpgsql security definer set search_path = pg_catalog as $$
declare v_role text; v_status text;
begin
  if auth.uid() is null or not exists (
    select 1 from auth.users a where a.id=auth.uid() and a.email_confirmed_at is not null
  ) then raise exception 'Verified sign-in required' using errcode='42501'; end if;
  if p_vehicle_type is null or p_vehicle_type not in ('motorcycle','car','van','truck')
    or p_vehicle_plate is null or length(trim(p_vehicle_plate)) not between 1 and 40 then
    raise exception 'Valid vehicle details required' using errcode='22023';
  end if;
  select u.role, u.status into v_role, v_status from public.users u where u.auth_user_id=auth.uid() for update;
  if not found then raise exception 'Linked profile required' using errcode='42501'; end if;
  if v_role <> 'customer' and not (v_role='rider' and v_status='pending') then
    raise exception 'This account cannot submit a rider application' using errcode='42501';
  end if;
  update public.users u set role='rider', status='pending', vehicle_type=p_vehicle_type,
    vehicle_plate=trim(p_vehicle_plate) where u.auth_user_id=auth.uid();
  return 'pending';
end;
$$;
drop function if exists deliveryboys_rider_guard.verified_rider_id();
drop function if exists deliveryboys_rider_guard.resolve_existing_profile(text);
drop function if exists deliveryboys_rider_guard.has_password_setup_session();
-- Keep verified_manager, has_delivery_session, has_google_session,
-- has_password_session and has_verified_email for the retained step-1
-- compatibility helpers. Keep the held-profile and held-binding triggers and
-- the private hold/binding tables. This proposal creates no Auth triggers.
commit;
```
