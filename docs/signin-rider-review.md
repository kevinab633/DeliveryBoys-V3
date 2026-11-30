# PR #8: sign-in, rider review and order-acceptance handoff

## Status and scope

**This PR is for review only. No SQL, Auth, Storage or policy changes were
applied; no preview or production functional tests were run. A branch push may
create an automated preview, but it is not being tested. Do not merge, promote
or apply without separate owner approval.** The one coordinated SQL file
is [`supabase/migrations/20261130000300_rider_server_guard.sql`](../supabase/migrations/20261130000300_rider_server_guard.sql).
It is under `migrations/`, where automation could apply it on a merge or deploy;
keep automation disabled until a separately approved rollout. The rollback and
quarantine proposal is in [`docs/rollback.md`](rollback.md). Earlier files in
`supabase/drafts/` are historical designs, not extra rollout steps. The two
superseded 20261206 PR drafts were removed rather than leave their insecure
contact-only interfaces as a competing deployment path.

## Sign-in, activation and signup

- Customer and rider application sign-in is **email and password, or Google**.
  There is no email-only or phone sign-in, and no phone signup identifier. OTP
  **codes** are deferred. A cached app role/contact is not proof: the client
  obtains an Auth user, calls the role-specific identity RPC, checks the same
  Auth user again and rereads the selected profile before opening it. Persisted
  sessions and Auth changes are rechecked before role-specific UI is shown.
- **Profiles with no login are held.** Any existing profile, including a
  manager or null-role row, without a stored link to a present Auth account is
  ineligible for automatic binding. A dangling Auth UUID, or a private binding
  for the wrong role, does not count as a login. Email links, password setup,
  Google and signup all refuse to attach held profiles and report **Account
  needs review** when an authenticated operation is checked.
  A private snapshot prevents later normalized-email changes or deletion of
  held rows from bypassing the hold or same-role duplicate check. The snapshot
  is not ownership proof.
  There is no claim, attestation, ownership-review or release operation in
  this PR. A profile with no email, including a phone-only profile, remains on
  hold; phone is not a sign-in identifier. No profile is deleted.
- Forgotten-password recovery at `/auth/password?role=customer|rider` asks
  Supabase Auth to send mail to the entered **current Auth email**, independently
  of application profiles, roles, earlier logins and prior email addresses. It
  does not create a pin or consult a profile; the generic response does not
  confirm that an account exists or that mail was delivered. The new links are
  designed to open in another browser or device; hosted behavior is unverified.
  Auth's implicit recovery redirect carries bearer tokens in the URL fragment;
  the app captures and removes it before loading the rest of the app, then
  uses a separate in-memory client. The recovery routes do not wait for app
  profile loading or session restoration. Refreshing or closing the reset page
  requires a new link. Previously issued browser-bound PKCE links are not
  exchanged by this client; request a new link after updating. The manager
  recovery route carries an allowlisted navigation hint through the callback,
  so even an invalid or expired link offers manager sign-in and a manager retry.
  The hint does not identify or authorize the Auth account.
  A recovery session does not establish a profile binding or app session, and
  an unlinked profile remains held even if its Auth account resets a password.
- Signed-in customers and riders can set or change their password from Profile.
  The app verifies the role-specific profile and fixes the Auth access token
  before making the update, so a later tab switch cannot redirect the update
  to a different user. Current-password, MFA, strength and reauthentication
  rules are enforced by the hosted Auth configuration, not by profile pins.
  The current-password field is optional because a Google-only account may set
  its first password; if the deployment requires a current password, Auth
  validates it. A fresh sign-in or additional verification may be required.
- After an actual failed password attempt, a verified Google-only Auth account
  with no encrypted password and no other identity receives exactly **This
  account uses Google. Sign in with Google.** This intentionally reveals
  provider status, which the owner explicitly accepted. The sign-in endpoint
  reserves per-email, signed browser-device and IP limits before calling Auth;
  only the trusted server can use the two-phase guard, and there is no public
  provider-only lookup action. The same guarded endpoint serves the fixed
  support manager password login.

- This hold applies to **application profiles**, not the separate Supabase
  Auth account. Normal signup or Google may create or auto-link an Auth account
  before the app rejects a held profile. No Auth table trigger, including an
  internal foreign-key trigger, Auth setting or automatic-linking behavior is
  changed. The role-specific duplicate check
  prevents creating a second same-role application profile, even though the
  initial Auth signup can already have occurred. Existing profiles in another
  role do not by themselves block profile signup for the selected role.
- New email signup collects email and password, sends a confirmation link,
  closes that temporary link session, and asks the user to sign in with the
  password. If no profile exists for the selected role, the user explicitly
  completes signup; `password_registration_identity()` checks the password
  session before displaying the completion form and `register_profile` checks
  it again on submission. Google onboarding uses its separate verified flow.
  Signup requires email; phone is an **optional contact detail**. SQL duplicate
  checks and locks are based on normalized email **within the selected role**,
  not phone; historical duplicates are not changed and ambiguous identities
  fail closed. Public image URL parameters are rejected by the registration
  and Google-completion operations; verification is submitted separately.
- Manager sign-in remains **Google or the existing Supabase email/password for
  `support.deliveryboysgh@gmail.com` only**. It never uses contact-only login
  or an email-link substitute. `my_manager_identity()` resolves exactly one
  complete support-email manager row already linked to that same Auth login;
  it never creates or links one. Unlinked, differently linked or duplicate
  manager rows fail closed with account-review wording. The dashboard rechecks
  on entry, Auth events and return to the foreground. Existing credentials and
  providers must already be configured; this PR provisions neither. Database
  support-account authority is still based on the verified support login and
  does not require a manager row; the hold prevents mapping an unlinked profile,
  not all database actions by that support login.
- The step-2 linked customer-to-rider API is retained. Its validated transition
  can only set pending/offline and updates the private role binding so the
  rider can sign in again; duplicate/conflicting profiles fail closed. It does
  not automatically link accounts or approve anyone.

## Private verification and the exact `Verification.tsx` changes

The private bucket `rider-verification` and compatibility column `selfie_url`
are **additive**. New ID/selfie paths are stored in private server-side tables,
not in the public user row or a public bucket. A rider preflights a matching
verified identity, uploads fresh non-upsert ID/selfie files in one batch, and
submits them with a separately selected, compressed public profile photo. SQL
checks ownership, object paths, size/MIME metadata, ETags, creation time and
batch; a confirmed submission atomically records references and resets the
rider to **pending and offline**, even on resubmission. It cannot approve.
Managers receive short-lived signed URLs for current private evidence; a
separate public-photo RPC serves only the small customer-visible JPEG. Old
external photo URLs continue to render. `selfie_url` stays null for new
submissions and the guard rejects a new public selfie value.

Relative to the PR base, **every change retained in `src/pages/Verification.tsx`
is related to private submission**:

1. Replace direct public-bucket uploads and public URLs with
   `makeProfilePhoto(...)` and the server-confirmed `update` submission of the
   ID, selfie and separate profile photo. Remove the old bucket constant and
   direct Supabase import.
2. Add a synchronous duplicate-submit guard and disable file inputs while
   saving, preventing the selected files changing mid-submission.
3. Reject empty files and mismatched MIME signatures; narrow the file picker to
   JPEG, PNG and WebP, matching the private upload rules.
4. Explain private evidence, customer-visible profile photo, pending/offline
   reset, verified email/password or Google sign-in, and the support link for
   phone-only profiles. Show server-confirmed success/failure messaging and
   navigate only after confirmation.

No other screen changes are retained in that file. `auth-removed-lines.md` is
not added or changed. The manager's conditional review compares the rendered
photo/evidence revision, but does not prove evidence was actually displayed;
review buttons are not gated on successful evidence loading. Historical public
ID/selfie URLs and already-issued signed URLs are not retroactively secured.

## Order writes and deferred step 3

| Path | Current behavior |
| --- | --- |
| `Book` creation | `createOrder` → `broadcastNewOrder` → `saveOrderToDatabase` still upserts a pending, unassigned row (`rider_id` and `rider_name` null). The creation path rejects assigned or non-pending payloads. Broadcast still precedes the background upsert. |
| `Book` cancellation | `cancelOrder` → `broadcastOrderCancelled` → `updateOrderInDatabase` still directly writes `cancelled` and the reason. |
| `RiderDashboard` pickup / transit / delivered | `updateOrderStatus` → `broadcastOrderStatus` → `updateOrderInDatabase` still directly writes `picked_up`, `in_transit`, or `delivered`; ownership and transitions are not server-authorized. The local lifecycle timestamps are not persisted by this updater. |
| Rider accept and compatibility `acceptOrder` | Both use `acceptOrderSecure` → `requestSecureOrderAcceptance` → `accept_delivery_order`. The server selects and assigns the approved, online, verified rider and sets `accepted`. The client waits for the confirmed row before local updates, notifications or broadcast. `broadcastOrderAccepted` emits only: it does **not** write `rider_id` or any other DB field. No optimistic acceptance path writes `rider_id`. |
| Expiry and received broadcasts | The expiry sweep changes local state only, not the DB. Received Realtime/local broadcasts update local state only and can still be forged. |
| Other updates | Location and dispatch-list updates still use the shared direct updater. `api/orders.js` was already disabled at the base and remains 410. |

**Step 3:** replace creation, cancellation, pickup, transit and delivered
writes with authorized atomic operations; fix the creation/broadcast race,
timestamp persistence, local-only expiry, and secure RLS, services and
broadcasts. Until then the unchanged direct cancellation/lifecycle paths can
race acceptance or be abused. The proposed trigger blocks direct assignment,
transition to accepted, and advancing an unassigned order, but does not secure
other order fields or trusted owner/service code.

## Sign-in, recovery and Supabase Auth linking

The Vercel functions require `NEXT_PUBLIC_SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` on the server, plus the exact HTTPS
`PASSWORD_SETUP_ORIGIN` for recovery redirects. The recovery function prefers
`SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` or `VITE_SUPABASE_ANON_KEY`
when configured, falling back to the server-only service key. Never expose the
service key to the browser. It is also used to sign the host-only device cookie
and HMAC the normalized email/device/IP rate-limit keys. Rotate it through a
coordinated rollout: rotation invalidates device cookies and effectively resets
rate buckets. A Vite-only static server does not implement these API routes.
The SPA rewrite excludes `/api` and `/api/*`, and the reset callback has
`no-store` and `no-referrer` headers.

`api/password-signin.js` reserves an attempt with the service-only
`password_signin_guard` RPC before sending email and password to Auth. The
fixed 15-minute ceilings are 10 attempts per normalized email, 30 per signed
browser-device cookie and 100 per trusted Vercel IP (IPv6 grouped by /64).
All allowed attempts, including successful ones, count. A blocked request does
not reach Auth. The guard's first phase returns no provider; after Auth returns
`invalid_credentials`, the trusted function consumes that reservation and
checks the current `auth.users.encrypted_password` and `auth.identities` rows.
Expired reservations cannot disclose and are pruned opportunistically; a
bounded cleanup also removes old rate windows. The server returns the Google
message only for one confirmed Auth user, at
least one Google identity, no other identity and no stored password. Ambiguous
or unavailable checks fail to the generic sign-in error. The service role is a
trusted boundary: anyone with that key could misuse the internal RPC, so it
must not be disclosed or exposed to arbitrary callers. No standalone public
provider lookup is supplied.

`api/password-setup.js` calls the standard Auth recovery endpoint for any
valid email, without reading or changing profiles. It deliberately uses Auth's
implicit recovery link rather than same-browser PKCE so the owner can open the
mail on another device. Once Auth has verified the emailed token it redirects
with session tokens in the URL fragment. The callback captures and removes the
fragment during startup, keeps it only in memory and isolates its session from
existing app sessions. The `type=recovery` fragment field is client-controlled;
it is not proof of a recovery session. Auth validates the bearer token and
applies its own password-update rules. On navigation away, the recovery client
aborts in-flight requests, waits for them to settle, and attempts local signout
before disposal. An aborted request might already have changed the password on
the server; signout and revocation are best effort, especially if the browser
closes or goes offline. Bearer fragments still carry XSS, malicious-extension,
shared-device and attacker-supplied-session risks; verify the displayed account.
Auth link expiry, one-time verification, mail scanners, redirect allowlists and
the security of every script on the callback origin must be reviewed in an
approved non-production environment. Do not log tokens, passwords, request
bodies or sensitive headers.

Supabase's normal Auth signup, recovery and automatic provider linking remain
unchanged. Google can auto-link to an existing Auth account with the same email
before the app receives the session; the hold protects the **application
profile**, not Auth identities, passwords or metadata. A same-role signup can
create an Auth account before profile registration is refused. These are
explicit scope choices, not guarantees of no Auth mutation. A valid recovery
session can update Auth directly regardless of any application-profile hold.

## SQL statement inventory, in file order

The SQL file itself is the complete statement list; this inventory groups
repeated grants and policies without omitting categories. In file order:

1. `BEGIN`; abort if the known historical `account_identity_links` table,
   identity-draft RPCs, an overloaded `link_auth_user`, a prior guard-table
   foreign key to `auth.users`, or an obsolete recovery pin/RPC is installed.
   Also abort if a client role belongs to `service_role`. Create private
   `deliveryboys_rider_guard` schema and revoke client schema access.
   Add `public.users.onboarding_completed` and additive `selfie_url`, with a
   comment on private selfie storage.
2. Create private `profile_bindings` and `transition_context`; enable RLS and
   revoke client table privileges. Create `legacy_profile_emails`, snapshot
   profiles with no present public Auth link or role-matched private Auth link
   by original role and email, enable RLS and revoke client/service access to
   the inventory. Dangling IDs and wrong-role private bindings do not exempt a
   row. A pre-existing hold table must have the expected nullable columns,
   primary key and restrictive profile foreign key or the transaction aborts.
   Install the `deliveryboys_pr8_held_profile` and `deliveryboys_pr8_held_binding`
   triggers so held rows cannot be attached, re-emailed or deleted through those
   tables. Create private, RLS-protected password sign-in limit and temporary
   reservation tables, expiration indexes, and the service-only two-phase
   `password_signin_guard`; clients cannot read these tables or invoke the RPC.
   Existing tables must have the required column types, nullability and primary
   keys; otherwise the transaction aborts.
3. Create private `verification_submissions`, `verification_used_objects`,
   `verification_current`, and `rider_profile_photos`; enable RLS and revoke
   client table privileges. Auth IDs are validated by server operations rather
   than Auth foreign keys, so this creates no internal Auth-table triggers.
4. Insert the private, 10 MB JPEG/PNG/WebP bucket if absent. The `DO` preflight
   aborts on an incompatible existing bucket, disabled Storage RLS, or client
   roles with bypass privileges; it does not alter an incompatible bucket.
5. Create/revoke private verified-email, password, Google and delivery-session
   helpers using confirmed Auth data and signed AMR.
6. Create/revoke private `register_profile`, the two authenticated-only public
   registration wrappers, and `password_registration_identity`.
7. Create/revoke private `resolve_existing_profile` and grant authenticated
   `resolve_delivery_identity` and `signup_confirmation_identity`. There is no
   recovery pin, profile-dependent recovery RPC or profile-claim function.
8. Create the private Google email/begin/complete functions and the four
   authenticated customer/rider wrappers. Replace the authenticated step-2
   application function in place with the pending/offline transition and
   private-binding update.
9. Create private verified manager/rider helpers. Replace `my_user_id`,
   `is_manager`, `save_signup_name` and `link_auth_user` with session and
   already-linked-only checks. Create public manager and Storage upload/read
   booleans with the grants needed by triggers and RLS.
10. Recreate this migration's three restrictive bucket-mutation policies;
    remove its old rollback quarantine if present; recreate its two permissive
    and four restrictive object policies. Other policies are not dropped.
11. Create and grant `prepare_rider_verification`,
    `rider_verification_documents`, `my_step1_manager_identity`,
    `my_manager_identity`, `submit_rider_verification`, and the intentionally
    public profile-photo-only RPC. Manager profile resolution requires an
    existing link to the verified support login.
12. Create the private `guard_user_fields` function and the
    `rider_server_guard_users` before-insert/update trigger. It protects the
    listed role, status, approval, onboarding and private-submission fields,
    allowing only the narrow server transition contexts.
13. Create authenticated `accept_delivery_order(uuid)`, private
    `guard_order_assignment`, and the `rider_server_guard_orders` trigger.
    `COMMIT` closes the transaction. The file deletes no historical users or
    orders and does not replace their existing permissive RLS policies.

The migration does not modify `auth.users`, `auth.identities`, Auth triggers
or Auth configuration. It does not replace the existing broad users/orders RLS
policies or delete historical rows. The proposed rollback retains the hold
inventory and profile/binding guards as a profile quarantine.

## Release blockers and limitations

1. **Identity and RLS:** existing `public.users` ALL and `public.orders`
   SELECT/INSERT/UPDATE policies remain permissive, including anonymous
   access. A setup-link session is not an application identity, but broad
   pre-existing policies still allow data access independently of it. Triggers
   protect selected fields and tracked legacy emails, not every read/delete,
   contact edit, approved-rider availability, order mutation or forged
   broadcast. Full identity/RLS and service authorization remain step 3.
2. **Held profiles:** profiles without a present Auth login, including a
   manager, dangling-ID or null-role row, remain blocked; the migration contains
   no operation to release, attest or claim one. A migration-time email snapshot
   cannot repair an address changed beforehand. Profiles linked before this
   migration may need a separate audit, because this migration cannot prove
   their original linking history. In particular, an old email-claim transaction
   committed before the first migration obtains its table lock looks linked to
   the snapshot. A separately approved rollout must quiesce old profile-binding
   traffic before installation; these local tests do not eliminate that window.
   The list of affected profiles is being handled separately; no live query was
   run here.
3. **Hosted Auth gate:** in an owner-approved non-production project, verify
   recovery mail templates, implicit redirect fragments, the allowlist/origin,
   link expiry, scanning, cross-device behavior, session revocation and Auth's
   configured password-change/current-password/reauthentication/MFA rules.
   Verify the sign-in guard owner can read `auth.users.encrypted_password` and
   `auth.identities`, Vercel supplies a single trusted client IP, the service
   key and origin are configured, and Auth returns the expected error code.
   If any earlier version of migration `20261130000300` was installed and
   recorded, migration tooling will not automatically rerun this modified file;
   a separately reviewed upgrade is needed. Inventory obsolete recovery-pin
   tables/RPCs and their data rather than dropping them blindly. If executed
   against those objects, this file aborts rather than removing them. The
   migration also aborts for known historical private
   identity paths, link overloads or guard FKs to `auth.users`, but cannot find
   every unknown binding path. Review existing guard/limit tables and
   `onboarding_completed`: `IF NOT EXISTS` does not retrofit their full schema
   or provenance. Local routing, PostgreSQL and mocks do not establish hosted
   Auth, Storage or deployed-secret behavior. Supabase may create or auto-link
   Auth accounts independently of the profile hold.

4. **Method proof:** generic `oauth` AMR does not identify its provider after
   another linked identity is removed. The SQL rejects currently linked
   non-Google OAuth/SSO identities, but a previously issued token can outlive
   unlinking. Generic `password` AMR does not identify email vs phone; the SQL
   denies password sessions for Auth users with a phone or phone identity.
   Provider-specific trusted session proof, provider configuration and session
   revocation remain required. Legitimate linked-phone users may need a
   reviewed migration; Google can still be used if allowed.
5. **Abuse/enumeration:** Google-only disclosure is intentional after failed
   sign-in. The limits apply to this app's guarded sign-in endpoint only: the
   unchanged public Supabase Auth password endpoint can be called directly and
   bypass these app-level counters. Device cookies can be cleared or rotated;
   the IP counter mitigates that but shared NATs can affect legitimate users,
   and distributed callers can still enumerate slowly. The trusted Vercel IP
   assumption must be verified and reconsidered for other proxies/hosts. Fixed
   windows have boundary bursts and targeted email lockout/denial-of-service
   risk. Recovery responses are generic but still need reviewed abuse controls,
   mail quota, timing/side-channel analysis and secret-safe logging. No global
   CAPTCHA, edge firewall, or independent Auth rate-limit configuration is
   installed by this PR.

6. **Storage and retention:** PGlite models metadata, not the deployed Storage
   service, object ownership, signed URLs, or the bytes. SQL trusts metadata;
   ensure clients cannot forge `storage.objects` through another API. MIME and
   JPEG framing are not image/identity validation. The older verification
   retention draft described deleting evidence on approval/replacement, but this
   migration retains historical/orphaned files and records indefinitely; there
   is no cleanup worker, quota or expiry. Without Auth foreign keys, a future
   Auth-account deletion can leave orphaned bindings or evidence; none is
   deleted here. Client deletion is denied. Resolve legal retention, historical
   public links, signed URL expiry, failed uploads, backups and trusted Storage-
   API cleanup without deleting public photos or weakening replay protection
   before rollout. Old clients cannot display new photo markers; coordinate
   clients and recovery.
7. **Order pipeline:** creation can be broadcast before its DB upsert finishes;
   a fast acceptance can fail or an order can remain local-only. Existing
   lifecycle writes, trusted definer/service code, and broadcasts remain
   insufficiently authorized. Step 3 is required.
8. **Validation:** local tests use mocked Auth/Storage schemas, isolated PGlite
   and PostgreSQL 15.20, not hosted Supabase Auth/Storage or production data.
   Local PostgreSQL exercised first-install and reapplication locking,
   same-role signup and Google races, held-profile/manager rejection,
   role-specific duplicates, concurrent rate limits and one-time consumption.
   The Auth triggers present in the fixture were unchanged. The reproducible
   multi-connection PostgreSQL harness is separate from `npm test` and must use
   an empty, disposable local database. These tests do not cover every
   concurrent Auth, privileged or unknown binding path. The app rejects a
   detected session change during password installation, but the shared SDK
   can still finish an older in-flight storage write; it is not a cross-tab
   atomic compare-and-set. No preview or production tests were run. Owner-
   approved integration tests and a deployment/rollback plan remain necessary.
   Build warnings and dependency audit findings are not resolved.

### Reproducing the local PostgreSQL races

Install PostgreSQL 15+ locally and `npm ci`. Use a **new disposable cluster and
empty database**; the harness creates test schemas and cluster-wide roles. It
refuses TCP, non-temporary data directories and a non-empty test database. For
example, with `initdb`, `pg_ctl` and `createdb` on the PATH:

```sh
work=$(mktemp -d)
initdb -D "$work/data" -A trust -U "$(id -un)"
mkdir "$work/socket"
pg_ctl -D "$work/data" -o "-c listen_addresses='' -c unix_socket_directories=$work/socket -p 55432" -w start
createdb -h "$work/socket" -p 55432 -U "$(id -un)" deliveryboys_guard_test_fresh
DELIVERYBOYS_TEST_PG_SOCKET="$work/socket" \
DELIVERYBOYS_TEST_PG_DATABASE=deliveryboys_guard_test_fresh \
DELIVERYBOYS_TEST_PG_USER="$(id -un)" DELIVERYBOYS_TEST_PG_PORT=55432 npm run test:postgres
pg_ctl -D "$work/data" -m fast -w stop
```

Never point the harness at hosted Supabase, production, or a shared cluster.
Each run needs a new empty database. The harness is not an integration test of
hosted Auth, Storage, Vercel or live data.
