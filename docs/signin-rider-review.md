# Sign-in and rider review: owner handoff

## PR #8 revision: proposed coordinated SQL (unapplied)

**No live SQL, Auth, storage or policy setting was changed.** Read-only catalog
inspection covered the relevant schema, grants and policies. No preview or
production functional tests were performed. The single proposed SQL file is
`supabase/migrations/20261130000300_rider_server_guard.sql`. The files in
`supabase/drafts/` are historical designs, not extra rollout steps; in
particular, do not apply the older identity or verification drafts wholesale.
Never apply anything live unless the owner explicitly says `apply live`.

The file is in the migrations directory, where deployment automation might run
it on merge/deploy. Keep such automation disabled until a separately authorized
rollout. This revision still has the release blockers below; the presence of one
SQL file is not a guarantee of production readiness. The rollback/recovery
proposal is in `docs/rollback.md`.

### SQL statement inventory (in file order)

The list groups repeated `ALTER`, `REVOKE`, `GRANT` and policy statements by
object; the SQL file is the authoritative, complete statement list.

1. `BEGIN`; `CREATE SCHEMA IF NOT EXISTS deliveryboys_rider_guard` and revoke
   client access to that schema.
2. `ALTER TABLE public.users ADD COLUMN IF NOT EXISTS onboarding_completed`
   (default true for existing users), and the **additive** `selfie_url text`;
   `COMMENT ON COLUMN` documents that new selfie paths stay in private records.
3. `CREATE TABLE IF NOT EXISTS` private `google_onboarding`,
   `transition_context`, `verification_submissions`,
   `verification_used_objects`, `verification_current`, and
   `rider_profile_photos`; enable RLS and revoke client table privileges.
4. `INSERT INTO storage.buckets ... ON CONFLICT DO NOTHING` creates the
   **private**, 10 MB `rider-verification` bucket with JPEG/PNG/WebP allowlist.
   A `DO` block aborts the transaction if an existing bucket differs, Storage
   table RLS is off, or client roles bypass RLS. It does not modify an
   incompatible existing bucket.
5. `CREATE OR REPLACE FUNCTION` private `register_profile` and public
   `register_direct_customer`/`register_direct_rider`; revoke default privileges
   and grant the two public operations to `anon` and `authenticated`.
6. Create/replace private `google_email`, `begin_google_onboarding`, and
   `complete_google_onboarding`, plus the four public customer/rider begin and
   complete wrappers; revoke defaults and grant wrappers to `authenticated`.
7. Replace `public.submit_step2_rider_application(text,text)` in place; revoke
   public/anon execution and grant the existing authenticated workflow. Existing
   trusted-role grants are not changed. Its transaction-scoped exception can
   only yield pending/offline, not approval.
8. Create/replace private `has_verified_email`, `verified_manager`,
   `verified_rider_id`, public boolean `deliveryboys_is_verified_manager`, and
   the public Storage RLS helpers `rider_verification_can_upload`/
   `rider_verification_can_read`; revoke private access and grant the booleans
   needed by the invoker trigger and policies.
9. `DROP POLICY IF EXISTS` and `CREATE POLICY` for this migration's own three
   `deliveryboys_pr8_bucket_isolate_{insert,update,delete}` policies on
   `storage.buckets`; drop the prior rollback quarantine if present, then
   recreate the six `deliveryboys_pr8_verification_{insert,select,isolate_insert,isolate_select,isolate_update,isolate_delete}`
   policies on `storage.objects`. Restrictive policies isolate the private
   bucket even if an unrelated permissive wildcard exists. They do not drop
   other policies, and block ordinary client update/deletion of evidence.
10. Create/replace `public.prepare_rider_verification`,
    `rider_verification_documents`, `my_step1_manager_identity`,
    `my_manager_identity`, `rider_public_profile_photo`, and
    `submit_rider_verification`; revoke default grants and grant verified
    operations to `authenticated`. Only the deliberately public
    **profile-photo** RPC is also granted to `anon`.
11. Create/replace private `guard_user_fields` and the
    `rider_server_guard_users` before-insert/update trigger. Protect role,
    status, listed approval fields, onboarding, the public selfie column, and
    private-submission photo revision; allow only the narrow server contexts.
12. Create/replace `public.accept_delivery_order(uuid)` with an authenticated
    execute grant, private `guard_order_assignment`, and the
    `rider_server_guard_orders` before-insert/update trigger.
13. `COMMIT`. A failure aborts the transaction; no existing users/orders
    policies or historical rows are deleted by this file.

### Manager sign-in and review

- The manager login screen offers Google or email/password for
  `support.deliveryboysgh@gmail.com` only. Email is checked before calling
  Supabase `signInWithPassword`; merely entering a contact cannot create a
  manager session. The optional verified preview uses the same screen. The
  generic Google and legacy local OTP/contact paths cannot open a manager.
- The client obtains a fresh Auth user, calls `my_manager_identity()`, rechecks
  the Auth user, and opens only the returned existing manager profile. The
  dashboard rechecks that identity on entry, Auth changes and resume; a cached
  app role is not enough. The RPC creates or links nothing. It requires exactly
  one complete manager row with the support email; an unlinked row is allowed,
  but a row linked to a different Auth ID or duplicate manager rows fail
  closed. A separately owned support customer row does not substitute for it.
- The SQL rider-field trigger and private evidence helpers now use the same
  verified-support check: confirmed email from `auth.users`, plus an Auth JWT
  AMR of `password`, or `oauth` with a Google identity and no other currently
  linked OAuth/SSO identity. The trigger remains invoker-security; a boolean
  definer wrapper reads Auth metadata without exposing it to clients. Unlike
  the dashboard identity RPC, this rider/evidence check does not require a
  manager profile row; the verified support Auth account is its authority.
  The earlier step-1 compatibility RPC still requires its existing link.
- **Provisioning is not part of this PR.** Email/password requires that the
  existing support Auth account already has a password and the email provider
  is enabled; Google requires Google Auth and the associated identity. Confirm
  those settings and the unique manager profile during a separately authorized
  rollout. No password, account, provider setting, or manager link was created
  or changed here. A missing RPC, ambiguous profile or failed Auth check denies
  access rather than falling back to contact-only login.
- **Method-proof limitation / release gate:** Supabase's ordinary AMR says
  `oauth`, not which OAuth provider was used; it can also say `password` without
  indicating whether email or phone was the login identifier. The UI offers
  only the specified email and Google. The SQL rejects an OAuth session while
  a non-Google OAuth/SSO identity is currently linked, but cannot identify an
  older OAuth token issued before a different provider was unlinked; the
  password check proves the support account's password, not the identifier
  entered. **The requested exact provider/identifier restriction is therefore
  not fully guaranteed.** Before rollout, use trusted provider-specific session
  proof or backend verification and test it in an authorized environment; also
  review provider configuration and revoke unsuitable existing sessions where
  authorized. Upstream Auth source observations are not proof of the deployed
  version. `public.is_manager()` itself is unchanged; other policies/functions
  that use it are not automatically updated for password sessions and must be
  audited before rollout. Existing permissive data policies remain a separate
  security problem.

### Verification and review behavior

- A rider preflights with a confirmed, linked Auth identity before uploading.
  They select a national ID and selfie for non-upsert uploads in a fresh batch,
  plus a separate profile photo. The server validates the linked rider, path,
  owner, batch, object ID, MIME/size metadata, ETags and creation time; then it
  atomically records the private references, updates the profile photo, and
  sets the rider **pending and offline**. This is allowed for a pending,
  rejected, approved or suspended rider; it is a request for manager review,
  **never approval**. An identical pending/offline retry returns the already
  committed row without another reset. The app updates local status only after
  a confirmed server response.
- `public.users.selfie_url` is an additive compatibility column, not the
  selfie reference: new evidence paths are stored in the private schema, and
  the submission clears public ID/selfie fields. A trigger blocks clients from
  writing a new public selfie value. Existing public/legacy evidence links are
  not made private or removed by the migration; the manager view labels its
  legacy ID fallback accordingly.
- A separately chosen JPEG (capped at 256 KiB) is intentionally available to
  customers via `rider_public_profile_photo`; public users rows hold only a
  revision marker. Old profile-photo URLs still render in the new client, but
  old clients cannot render the new marker. Coordinate clients and SQL. A
  verified manager receives only the current private ID/selfie paths and
  exchanges them for 300-second signed URLs; the mounted view refreshes them
  after 240 seconds and does not persist the URLs in the user store. Already
  issued signed URLs are bearer URLs and can remain usable until expiry even
  after access or status changes; a viewer can save an image.
- Manager approval/rejection/suspension still uses a server-confirmed decision.
  The current UI compares the displayed photo/evidence revision in its write,
  so a concurrent resubmission causes that stale UI decision to fail and asks
  for a refresh. This is a client-side convention, not proof the manager
  actually viewed the evidence, and older or modified clients can bypass the
  conditional comparison. Existing manager approval behavior does not require
  a document to be present. Incomplete Google onboarding cannot be approved.
- Contact-only rider sessions can still open the existing dashboard but cannot
  submit private proof or accept orders without a matching verified Auth
  session. For an existing email rider, the UI points to Google sign-in using
  that email; a phone-only rider is directed to support for a reviewed identity
  link. The current manager screen uses the dedicated identity RPC described
  above, not the older preview fallback.

### Order write inventory and step 3 item

The current application source has two direct `public.orders` write sites,
centralized in `src/lib/syncService.ts`. This inventory distinguishes actual
Postgres writes from in-memory state and historical drafts:

| Screen / entry point | Function chain and current behavior |
| --- | --- |
| `Book` — instant or scheduled booking | `createOrder` → `broadcastNewOrder` → `saveOrderToDatabase` → `orderToRow` **upserts** a new `status='pending'`, `rider_id=NULL`, `rider_name=NULL` row. The creation path now refuses assigned or non-pending orders; it is not an acceptance path. The broadcast still precedes the background upsert. |
| `Book` — cancel searching | `cancelOrder` → `broadcastOrderCancelled` → `updateOrderInDatabase` directly writes `status='cancelled'` and a reason. The pending check is local, not an atomic server authorization/transition check. |
| `RiderDashboard` — Mark Picked Up / Start Delivery / Mark Delivered (including navigation view) | `handleStatusUpdate` → `updateOrderStatus` → `broadcastOrderStatus` → `updateOrderInDatabase` directly writes `picked_up`, `in_transit`, or `delivered`. The shared updater can also be called with other non-`accepted` statuses. It does not enforce rider ownership or transition order server-side. The local/broadcast pickup and delivery timestamps are not persisted by this update payload. |
| `RiderDashboard` — Accept, and legacy `acceptOrder` store entry point | Both call `acceptOrderSecure` → `requestSecureOrderAcceptance` → **`accept_delivery_order`**. The database selects the rider and writes `rider_id`, `rider_name`, `status='accepted'` and the acceptance timestamp. The client waits for the confirmed row before changing local state, notifying or broadcasting. `broadcastOrderAccepted` does not write the database. The generic updater and creation upsert now reject client-selected assignments/accepted status. |
| App-wide expiry sweep | `App` calls `sweepExpiredOrders`; it changes expired pending orders to `cancelled` **only in local state**, without a database update or cancellation broadcast. This is not a persistent cancellation. |
| Incoming Realtime/local broadcasts and fetches | `handleIncomingSyncEvent`, `applyRemoteOrderAccepted`, `applyRemoteStatus`, `applyRemoteCancel`, `applyRemoteOrder`, `mergeRemoteOrders`, and `__applyServerOrder` change **local state only**. Accepted broadcasts can still be forged; these handlers are not server authorization. |
| Other order updates | `broadcastRiderLocation` and `broadcastDispatchExpanded` also call `updateOrderInDatabase`, but write `rider_location` or `dispatched_to`, not assignment/status. `MyOrders`, `Track`, and the manager order screens display data; they do not directly write these fields. The old service-role `api/orders.js` is disabled (410). The similarly named acceptance SQL in `supabase/drafts/` is historical, not another rollout step. |

**Step 3:** retain the non-acceptance lifecycle paths above for now, as requested;
replace them later with authorized, atomic creation/cancellation/pickup/transit/
delivery operations, fix the background-upsert/broadcast race and timestamp
persistence, reconcile auto-cancellation, and secure broadcasts and RLS. Until
then direct cancellation/status writes remain permissive and can race acceptance.
The proposed database trigger rejects client assignment and transition to
`accepted` (and advances on an unassigned order), but does not secure the rest of
the order lifecycle or trusted owner/service code. None of these protections
exists live until a separately authorized deployment.

### Retention conflict — release blocker

The earlier **unapplied** `20261127_rider_verification_draft.sql` and
`verificationRetention.ts` describe deleting verification evidence after
approval and deleting replaced rejected evidence after a successful replacement,
while retaining profile photos. **This migration does not implement that
retention behavior.** Approval and replacement leave previous private ID/selfie
objects and submission/replay records in place. Failed or abandoned uploads can
also leave orphaned objects indefinitely; the verified uploader can still read
their own historical/orphaned objects, while managers can read only the current
submission. There is no deletion queue, expiry, or upload quota for this flow.
The repository's commission-jobs worker services a different draft's queue; it
is not wired to these evidence records. Client object deletion is intentionally
denied. The profile photo is retained.

Before rollout, the owner must resolve the retention policy and provision/review
a trusted, retrying Storage-API cleanup process, including failed uploads,
approval and replacement, without deleting profile photos or weakening replay
protection. Deleting only database metadata is not equivalent to deleting
Storage bytes. Treat this as a deployment blocker, not as deletion-on-approval
already implemented. Signed URL expiry, historical public links, backups, legal
retention and error monitoring also need a documented recovery/deletion plan.

### Other release blockers and limitations

- The original `public.users` ALL and `public.orders` SELECT/INSERT/UPDATE
  policies are still permissive, including to anonymous callers. An incomplete
  or profile-less identity does **not** have "no data access". Triggers block
  the specific role/approval and assignment mutations above, not arbitrary
  reads/deletes, contact changes, an approved rider's availability, other order
  tampering, or forged broadcasts. The existing `is_manager()` still trusts
  provider account metadata; this migration's rider/evidence guard uses the
  separate support-account AMR check described above, not that old helper.
- Initial Google-to-legacy-rider binding and the acceptance RPC still depend on
  a publicly mutable legacy email. A malicious edit before binding can transfer
  access or satisfy acceptance. The new private binding prevents *subsequent*
  email edits from transferring already-bound evidence, but is not a complete
  identity migration. `link_auth_user()` can create a customer and
  `auth_user_id` is unique; Google onboarding does not automatically use it.
  Other trusted-owner SECURITY DEFINER functions and owner/service-role code
  may bypass RLS or guard assumptions. Complete identity, RLS, service API,
  and broadcast authorization work before treating this as secure.
- The existing order creation path broadcasts a new order before its background
  upsert finishes. A fast rider may see an order that the acceptance RPC cannot
  yet find, or a failed insert may leave a local/broadcast-only order; there is
  no automatic persisted-order retry. The guard rejects an upsert that would
  erase a committed assignment, but it does not fix this creation race or
  authorize other order mutations. Reconcile and test the order pipeline before
  rollout.
- Upload checks rely on Storage-generated `owner_id`, `size`, `mimetype`,
  `eTag`, and creation-time semantics. The PGlite tests simulate metadata and
  wildcard policies; they do **not** exercise the deployed Storage service,
  signed-URL behavior, MIME validation, or upload probes. The SQL validates
  Storage metadata, not the existence or contents of the underlying bytes; if
  direct client inserts into `storage.objects` are exposed through another API,
  those rows could be forged. ETags and timestamps establish fresh references,
  not genuine identity documents or proof that an old image was not re-encoded.
  Client image checks and JPEG framing are not
  content/identity verification, and the user can choose the same content for
  the public profile photo. No rate limit or abuse protection is provided.
- Google OAuth can create an Auth identity before callback; if begin succeeds,
  an incomplete app profile also exists until onboarding completes. Signing in
  again with the same role can resume it; sign-out does not delete the Auth
  identity. Direct contact signup remains unverified. Manager sign-in, direct
  signup, Google onboarding, private verification and acceptance fail closed if
  their RPCs are absent, so coordinate release and any authorized SQL rollout.
- No preview or production tests were run as requested. Local automated tests
  are mocks and isolated PGlite only; real Auth/Storage and owner-approved
  integration testing remain required after the owner separately authorizes a
  suitable environment. Dependency audit and build warnings are not addressed
  by this PR.

## Earlier draft notes (historical; superseded by the revision above)

## Deployment gate

**No live database, authentication, storage, or policy change was made.** The
SQL files in `supabase/drafts/` are review drafts, not migrations. Do not
apply them without the owner's explicit `apply live` instruction and a
separate rollout review.

The client now calls `register_direct_customer` or `register_direct_rider`
instead of writing a browser-chosen role. Until those server operations exist,
**both customer and rider signup fail closed** with an unavailable message;
no fake/local account is created. Coordinate the application release and the
server rollout so signup is not unintentionally interrupted. Existing-account
sign-in does not depend on these new signup functions.

The draft signup functions preserve the legacy contact-only interface and
therefore **do not verify ownership of an email or phone**. They are not safe
to deploy as an authentication solution: verified identity, abuse/rate-limit
controls, and the complete policy and client migration need separate review.
Likewise, current contact-only sign-in, public data policies, local state, and
broadcasts do not constitute authorization. Historically a person who knew a
contact could impersonate a manager or approved rider. The coordinated
revision above removes contact-only manager login, but contact-only rider/customer
impersonation and the permissive policies remain. The earlier draft
prevented app-profile creation during Google sign-in; that behavior has been
**superseded** by the owner-approved pre-onboarding creation described above.
The provider can still create an Auth identity before the app performs its
lookup. No Auth settings were changed.

`20261206_rider_access_server_guard.sql` is a proposed enforcement layer: it
blocks direct role/status changes, requires a linked verified rider for
availability/assignments, checks approval at the database, and requires a
verified manager session for review decisions. **It is not a standalone
migration**: current direct manager review and order/availability clients,
service-role operations, verification/resubmission, identity linking, and RLS
must be migrated and tested together. The draft can block the current app and
maintenance jobs if applied as-is. Reconcile its triggers with the existing
identity, order-acceptance, and commission drafts, and review historical riders
that are pending but marked online, without deleting or silently changing rows.

The client checks fresh approval before online/accept actions, filters pending
riders from dispatch, and shows a review state, but a modified browser can
bypass these checks until server authorization is deployed. A failed approval
refresh fails closed for those actions. A saved app session is rechecked against
its database row before the role-specific UI is displayed; it is signed out
locally if the row is missing, changed role, or cannot be checked.

## Duplicate accounts

Contact lookup is scoped to the requested role. For an exact email (ignoring
case) or exact phone match, the earliest `created_at` wins, nulls last, with
`id` as a deterministic tie-breaker. The browser logs a warning containing the
role, contact method, total count and up to two row IDs (not the contact). No
row is removed or modified to resolve duplicates. The following optional,
read-only queries can help the owner review all duplicate IDs; they have **not**
been run against the live project:

```sql
select role, lower(email) as email, count(*) as row_count,
       array_agg(id order by created_at asc nulls last, id asc) as ids
from public.users where email is not null
group by role, lower(email) having count(*) > 1;

select role, phone, count(*) as row_count,
       array_agg(id order by created_at asc nulls last, id asc) as ids
from public.users where phone is not null
group by role, phone having count(*) > 1;
```

The support address is not promoted to customer or manager on sign-in. A
customer lookup succeeds only when a customer row exists; new direct signup
with that address is rejected by the draft server functions. Existing rows of
other roles remain untouched.

## Validation scope

Automated tests use mocked clients and an in-process PostgreSQL-compatible
PGlite database; they do not contact the production database. Preview testing is
intentionally skipped. Production testing is reserved for after merge and the
owner's separately approved rollout.
