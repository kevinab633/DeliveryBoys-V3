# PR #8: sign-in, rider review and order-acceptance handoff

## Status and scope

**This PR is for review only. No SQL, Auth, Storage or policy changes were
applied; no preview or production functional tests were run. Do not merge,
deploy or apply without separate owner approval.** The one coordinated SQL file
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
- Already-linked customer/rider profiles can request a recovery link at
  `/auth/password?role=customer|rider`. The public request response is generic;
  only a server-only lookup can decide whether to send a link, and it requires
  exactly one matching, already-confirmed Auth email. The user opens it in the
  requesting browser, sets a password and signs in normally. The recovery
  session cannot claim or bind a profile. Before issuing mail, the
  trusted server records a private continuity pin for the already-linked role,
  email, Auth ID and profile ID. If mail delivery or password update fails,
  the pin remains and another link can be requested for that exact tuple;
  replacing any part of it fails closed. This is not an ownership attestation
  or a new profile binding. Pins are retained even after success or row deletion,
  with no release operation in this PR; legitimate later email, Auth or profile
  changes therefore block recovery until a separately approved solution exists.
  A separate in-memory recovery client prevents a sign-in in another browser
  tab from changing the target login. The recheck and Auth password update are
  not one atomic transaction; a concurrent Auth/profile change between them
  is not locked. Refreshing or closing the setup page requires a new link. The
  link session is not a delivery or manager session.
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

## Setup endpoint and Supabase Auth linking

`api/password-setup.js` runs on the trusted server. Configure
`NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and an exact HTTPS
`PASSWORD_SETUP_ORIGIN` there only; never expose the service key to the
browser. The Vercel API path is excluded from the SPA rewrite. A Vite-only
static dev server does not implement this endpoint. The setup page disables
the SDK's automatic PKCE callback and exchanges the recovery code through the
endpoint using the original browser's verifier. It removes the code from
browser history and is served with a no-referrer/no-store policy. The request
endpoint never returns the lookup result and never creates or binds a profile;
its service-only preparation RPC can insert the continuity pin for a unique
already-linked tuple. Public request responses are uniform, although timing
and mail-delivery side channels still need separate review.

Supabase's normal Auth signup, recovery and Google auto-link behavior remain
unchanged. Google can auto-link a verified provider to an existing Auth account
with the same email before the app receives the session; the hold protects the
application profile, **not** Auth identities, passwords or metadata. A new
same-role signup can create an Auth account before profile registration is
refused. These are explicit scope choices, not guarantees of no Auth mutation.
The endpoint sends recovery only when the server finds exactly one matching,
already-linked profile and confirmed Auth login. Recovery does not establish a
new link. The pin and browser checks do not restrict Supabase's independent
Auth endpoints: a recovery token can call Auth's password-update API directly.
They protect application-profile handling, not the Auth password itself.

## SQL statement inventory, in file order

The SQL file itself is the complete statement list; this inventory groups
repeated grants and policies without omitting categories. In file order:

1. `BEGIN`; abort if the known historical `account_identity_links` table,
   identity-draft RPCs, an overloaded `link_auth_user`, or a prior guard-table
   foreign key to `auth.users` are installed. Create private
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
   tables. Create the private, RLS-protected `password_recovery_pins` continuity
   table; it has no Auth or profile foreign keys and is not client/service
   readable. An existing pin table must have the required columns and uniqueness
   constraints and no foreign key, or the transaction aborts.
3. Create private `verification_submissions`, `verification_used_objects`,
   `verification_current`, and `rider_profile_photos`; enable RLS and revoke
   client table privileges. Auth IDs are validated by server operations rather
   than Auth foreign keys, so this creates no internal Auth-table triggers.
4. Insert the private, 10 MB JPEG/PNG/WebP bucket if absent. The `DO` preflight
   aborts on an incompatible existing bucket, disabled Storage RLS, or client
   roles with bypass privileges; it does not alter an incompatible bucket.
5. Create/revoke private verified-email, password, Google, delivery-session and
   password-setup-session helpers using confirmed Auth data and signed AMR.
6. Create/revoke private `register_profile`, the two authenticated-only public
   registration wrappers, and `password_registration_identity`.
7. Create/revoke private `resolve_existing_profile` and grant authenticated
   `resolve_delivery_identity`. Create service-only `password_setup_action`
   and `prepare_password_recovery`, plus authenticated-only
   `signup_confirmation_identity` and `password_setup_identity`. The service
   preparation pins an already-linked tuple, while the recovery identity RPC
   checks the pin and current role/email/binding; no profile-claim function is
   provided.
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
3. **Hosted Auth gate:** verify the existing linked-account recovery flow,
   mail templates, PKCE challenge and redirect preservation, `recovery` AMR,
   strict redirect allowlist, exact origin, session revocation and same-browser
   behavior in an owner-approved non-production environment before rollout.
   Confirm the owner has the required read/trigger privileges and that no
   already-installed `password_setup_identity(text)` has an incompatible
   return type; a conflicting function must not be dropped without approval.
   The migration aborts if the known historical private identity-link table,
   its public binding RPCs, a `link_auth_user` overload, or an existing guard
   foreign key to `auth.users` exists. It cannot discover every unknown binding
   path: inspect other installed definer RPCs, triggers and private link tables
   in an authorized non-live schema copy. Review any pre-existing guard tables,
   especially `legacy_profile_emails` and `password_recovery_pins`, and existing
   `onboarding_completed`: `IF NOT EXISTS` does not retrofit their columns,
   nullability, constraints or data. The hold/pin checks cover essential
   invariants, not the complete schema, triggers or provenance of existing
   rows; a pre-existing null onboarding value fails closed rather than being
   repaired. The local Vercel routing transform excludes `/api` and `/api/*`
   from the SPA fallback and applies no-store/no-referrer to the password
   callback with or without a trailing slash; this does not prove that the
   deployed function or secrets are configured.
   Local PostgreSQL and mocks do not establish hosted behavior. Supabase Auth
   can still create or auto-link accounts independently of the profile hold.
4. **Method proof:** generic `oauth` AMR does not identify its provider after
   another linked identity is removed. The SQL rejects currently linked
   non-Google OAuth/SSO identities, but a previously issued token can outlive
   unlinking. Generic `password` AMR does not identify email vs phone; the SQL
   denies password sessions for Auth users with a phone or phone identity.
   Provider-specific trusted session proof, provider configuration and session
   revocation remain required. Legitimate linked-phone users may need a
   reviewed migration; Google can still be used if allowed.
5. **Abuse/enumeration:** `password_setup_action` and
   `prepare_password_recovery` are executable by service role only, and the
   HTTP endpoint returns a uniform message. An unauthenticated request can
   nevertheless create a permanent pin for an already-linked tuple, even if
   mail fails, potentially blocking a later legitimate identity change. The
   endpoint still needs a reviewed distributed rate limit/CAPTCHA, secret-safe
   logs, email quota, pin retention and timing/side-channel analysis. Supabase's
   independent Auth endpoints and the existing public profile policy are outside
   that uniform response. No distributed abuse control is implemented here.
6. **Storage and retention:** PGlite models metadata, not the deployed Storage
   service, object ownership, signed URLs, or the bytes. SQL trusts metadata;
   ensure clients cannot forge `storage.objects` through another API. MIME and
   JPEG framing are not image/identity validation. The older verification
   retention draft described deleting evidence on approval/replacement, but this
   migration retains historical/orphaned files and records indefinitely; there
   is no cleanup worker, quota or expiry. Without Auth foreign keys, a future
   Auth-account deletion can leave orphaned bindings, pins or evidence; none is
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
   role-specific duplicates and concurrent linked-recovery preparation. The
   Auth triggers present in the fixture were unchanged. The multi-connection
   PostgreSQL harness was temporary and is not part of `npm test`; make those
   race checks reproducible before rollout. These tests do not cover every
   concurrent Auth, privileged or unknown binding path. No preview or
   production tests were run. Owner-approved integration tests and a
   deployment/rollback plan remain necessary. Build warnings and dependency
   audit findings are not resolved.
