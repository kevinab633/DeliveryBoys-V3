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
- An existing email profile without a usable password can request an email
  confirmation/recovery link at `/auth/password?role=customer|rider`, open it
  in the **same browser**, choose a password, and then sign in with email and
  password. If there is no Auth account, the client calls Supabase's
  `signInWithOtp` **email-link API only for this setup**. The intended Auth
  implementation creates the missing Auth account with a server-generated
  secret, not a browser-chosen initial password, and sends a confirmation
  link. No code-entry UI is provided. If an Auth account already exists, it
  uses password recovery. A race may yield a `magiclink` session; the SQL
  permits that session only for password setup, **not** delivery or manager
  sign-in. The link holder must set a password and the temporary session is
  ended before normal sign-in. Confirm this precise behavior in the deployed
  Auth version before release; an email-link API is not an email-only app login.
- A phone-only profile has **no supported sign-in or migration path** yet. It
  needs an email added through a separately reviewed, ownership-verifying
  support procedure before the link/set-password or Google flows can work.
  No such procedure is implemented by this PR. Do not create a second rider
  profile as a substitute.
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
  complete support-email manager row; it never creates or links one. A row
  linked to a different Auth user or duplicate manager rows fail closed. The
  dashboard rechecks on entry, Auth events and return to the foreground. Existing
  credentials and providers must already be configured; this PR provisions
  neither. The trigger's support-account check does not require a manager row,
  whereas opening the dashboard does.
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

## SQL statement inventory, in file order

The SQL file itself is the complete statement list; this inventory groups
repeated grants and policies without omitting categories.

1. `BEGIN`; create private `deliveryboys_rider_guard` schema and revoke client
   schema access. Add `public.users.onboarding_completed` and additive
   `selfie_url`, with a comment on private selfie storage.
2. Create private `profile_bindings`, `transition_context`,
   `verification_submissions`, `verification_used_objects`,
   `verification_current`, and `rider_profile_photos`; enable RLS and revoke
   client table privileges.
3. Insert the private, 10 MB JPEG/PNG/WebP bucket if absent. The `DO` preflight
   aborts on an incompatible existing bucket, disabled Storage RLS, or client
   roles with bypass privileges; it does not alter an incompatible bucket.
4. Create/revoke private verified-email, password, Google, delivery-session and
   password-setup-session helpers using confirmed Auth data and signed AMR.
5. Create/revoke private `register_profile`, the two authenticated-only public
   registration wrappers, and `password_registration_identity`.
6. Create/revoke private `resolve_existing_profile` and grant authenticated
   `resolve_delivery_identity`. Create `password_setup_action` (anon and
   authenticated), `signup_confirmation_identity` and
   `password_setup_identity` (authenticated). These enforce role, email and
   conflict checks as described above.
7. Create the private Google email/begin/complete functions and the four
   authenticated customer/rider wrappers. Replace the authenticated step-2
   application function in place with the pending/offline transition and
   private-binding update.
8. Create private verified manager/rider helpers, public manager boolean and
   Storage upload/read booleans with the grants needed by triggers/RLS.
9. Recreate this migration's three restrictive bucket-mutation policies;
   remove its old rollback quarantine if present; recreate its two permissive
   and four restrictive object policies. Other policies are not dropped.
10. Create and grant `prepare_rider_verification`,
    `rider_verification_documents`, `my_step1_manager_identity`,
    `my_manager_identity`, `submit_rider_verification`, and the intentionally
    public profile-photo-only RPC.
11. Create the private `guard_user_fields` function and the
    `rider_server_guard_users` before-insert/update trigger. It protects the
    listed role, status, approval, onboarding and private-submission fields,
    allowing only the narrow server transition contexts.
12. Create authenticated `accept_delivery_order(uuid)`, private
    `guard_order_assignment`, and the `rider_server_guard_orders` trigger.
    `COMMIT` closes the transaction. The file deletes no historical users or
    orders and does not replace their existing permissive RLS policies.

## Release blockers and limitations

1. **Identity and RLS:** the existing `public.users` ALL and `public.orders`
   SELECT/INSERT/UPDATE policies remain permissive, including anonymous
   access. A profile-less or setup-link session does not have "no data
   access". Triggers guard selected mutations, not arbitrary reads/deletes,
   contact edits, approved-rider availability, other order tampering, or
   forged broadcasts. `public.is_manager()` is unchanged and other policies
   using it must be audited. The verified app UI is not a substitute for RLS.
2. **Legacy ownership:** initial email-to-profile binding remains weak because
   the public profile email is editable. Existing `link_auth_user()` can create
   a customer and has a unique `auth_user_id`; it is not assumed to safely
   choose roles or the support row. A maliciously created unconfirmed Auth
   account, later confirmed by the email owner outside the intended setup flow,
   can also undermine legacy account ownership. Review pre-account takeover,
   email-change and link recovery, bind existing profiles using trusted proof,
   and enforce RLS before rollout. Existing profile email editing does not
   change the Auth email and can make subsequent revalidation fail; a verified
   email-change workflow is still needed. Phone-only migration is unresolved.
3. **Auth behavior:** verify the actual deployed Auth version, email
   confirmation enabled server-side, link-only email templates, PKCE and the
   redirect allowlist for `/auth/confirm`, `/auth/set-password`, Google and
   manager callbacks, including the appended flow identifier and same-browser
   requirements. Verify that missing-account email-link signup uses a secret
   unknown to the requester, that unconfirmed accounts/recovery are handled
   safely, and that update-password ends other sessions. The expected PKCE AMR
   values are `email/signup`, `recovery`, `magiclink`, `password`, and `oauth`;
   upstream source is not proof of the deployed version. Confirm support
   credentials/providers without creating or changing them in this PR.
4. **Method proof:** generic `oauth` AMR does not identify its provider after
   another linked identity is removed. The SQL rejects currently linked
   non-Google OAuth/SSO identities, but a previously issued token can outlive
   unlinking. Generic `password` AMR does not identify email vs phone; the SQL
   denies password sessions for Auth users with a phone or phone identity.
   Provider-specific trusted session proof, provider configuration, session
   revocation and authorized integration tests remain required for the exact
   Google/email-only requirement. This can lock out a legitimate linked-phone
   user until a reviewed migration; Google can still be used if allowed.
5. **Abuse/enumeration:** anonymous `password_setup_action` distinguishes an
   existing Auth account for an already public profile email. Email-link/signup
   and recovery endpoints can be abused for mail or account creation; review
   rate limits, CAPTCHA, enumeration and the eligibility endpoint before
   exposing them. UI generic messaging does not eliminate network enumeration.
6. **Storage and retention:** PGlite models metadata, not the deployed Storage
   service, object ownership, signed URLs, or the bytes. SQL trusts metadata;
   ensure clients cannot forge `storage.objects` through another API. MIME and
   JPEG framing are not image/identity validation. The older verification
   retention draft described deleting evidence on approval/replacement, but this
   migration retains historical/orphaned files and records indefinitely; there
   is no cleanup worker, quota or expiry. Client deletion is denied. Resolve
   legal retention, historical public links, signed URL expiry, failed uploads,
   backups and trusted Storage-API cleanup without deleting public photos or
   weakening replay protection before rollout. Old clients cannot display new
   photo markers; coordinate clients and recovery.
7. **Order pipeline:** creation can be broadcast before its DB upsert finishes;
   a fast acceptance can fail or an order can remain local-only. Existing
   lifecycle writes, trusted definer/service code, and broadcasts remain
   insufficiently authorized. Step 3 is required.
8. **Validation:** local tests use mocks and isolated PGlite, not real Supabase
   Auth/Storage or production data. No preview or production tests were run.
   Owner-approved integration tests and a deployment/rollback plan remain
   necessary. Build warnings and dependency audit findings are not resolved.
