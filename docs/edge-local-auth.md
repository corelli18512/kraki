# Edge-local challenge auth

Regional Heads (edges, e.g. CN) delegate sign-in to the account service
(Tokyo). That stays true for everything that needs the account service to
decide: new devices, pairing, GitHub / token sign-in, region assignment.

What changed is the most common case: a device that the account service has
already verified signing in again (every app reconnect, every return from the
background). Diag 2026-10-12→21 showed 62% of an iPhone's return-to-foreground
time in `ws open → auth_ok` (p50 760 ms), and two cross-border HTTPS round
trips per sign-in (`/api/auth/challenge`, `/api/auth/verify`, 180–350 ms each,
no connection reuse) were most of it.

## How it works

`EdgeAuthCache` (packages/head/src/edge-auth-cache.ts) keeps, per device, the
last successful answer the account service gave this edge (a sign-in through
it, or a renewal, see 5.), the time it was given, and when the device last
signed in here. For a device with such an answer from the last 24 hours whose
public key still matches this edge's device mirror:

1. `startChallenge` issues the nonce locally (no network).
2. `verifyChallenge` verifies the signature locally against that public key
   and answers `auth_ok` immediately (`local: true` in the log line).
3. In the background (at most once a minute per device) the edge asks
   `/api/devices/status` about that one device (the account service only
   verifies answers to nonces it issued itself, so the edge's nonce cannot
   be re-verified there). `ok` alone does not extend the answer's age (only
   a renewal, 5., does; this check asks for one too when it is due); a rejection
   (`unknown_device`, `device_removed`, `account_deleted`, `wrong_region`, `key_changed`)
   forgets the device and closes its socket, as the 5-minute poll below
   does. Transient errors change nothing.
4. Every 5 minutes the edge posts every cached device (id, the account it
   trusts it for, its signing-key fingerprint) to `/api/devices/status` on
   the account service. Answers: `ok`; `device_removed` (a computer removed
   in Devices › Remove: its daemon signs out instead of signing in again
   with its saved credential) or `unknown_device` (a removed phone or
   browser, or the id now belongs to another account) → forget + close with
   that auth error;
   `account_deleted`; `wrong_region` (with the redirect); `key_changed` →
   forget and close (1012) so the device signs in again remotely. Before
   each poll the edge drops cached devices whose answer is older than 24
   hours (they can't sign in locally anyway) unless they are connected:
   a connected device stays in the poll so a removal still closes it.
5. Renewal: in the same requests (the 5-minute poll and the background
   check above) the edge marks, with `renew: true`, each
   device whose answer is at least 12 hours old (or would expire before the
   next poll) and that signed in here, locally or remotely, within the last
   30 days (oldest first, at most 20 per request). For each of those that is
   `ok` (same account, same signing key, right region, not deleted) the
   account service adds to `results` the answer a verified challenge of that
   device would give now (user, device list, GitHub client id, VAPID key).
   It changes nothing there: no `last_seen`, no key update, no region
   assignment; a renewal is not a sign-in and does not make the device look
   online. It answers at most 25 per request and stops adding once the
   answers pass 64 KB; the rest are asked again at the next poll. The edge
   stores an answer only if it is about exactly the account and key it
   asked for and nothing changed for the device since the request was sent
   (no removal, account deletion, revocation, key change, or newer answer
   from a sign-in or another renewal); its age counts from when the request
   was sent. A renewal updates no socket and sends nothing to clients; a
   later local sign-in answers with the fresher user and device data.
   Each poll that renewed anything logs `Edge-local auth renewed`
   (`renewed`: count) and counts `auth.localRenewed`.

So a device in regular use (an app, a Tentacle) always has a recent answer
when it signs in, and never waits for the account service on a return.

Everything else uses the old remote path unchanged:

- a device this edge has no fresh answer for: its first sign-in here; a
  device that has not signed in here for 30 days (no longer renewed, so its
  answer ages out after 24 more hours and it signs in remotely once); every
  device after the account service was unreachable (or did not renew) for
  more than 24 hours;
- a changed encryption key (the account service must store it before others
  encrypt to it; the challenge then comes from the account service too) or a
  signature that does not verify with the cached key (answered with the
  account service's verdict on the device, else retryably: it did not issue
  that nonce);
- a single-use or token credential (pairing, OAuth code, `github_token`).

Local trust only switches on after the account service has answered a
status poll, so an edge deployed before its account service never trusts
locally, and turning the account service's endpoint off turns it off at the
next poll. `KRAKI_EDGE_LOCAL_AUTH=0` disables it on an edge (no polls, so no
renewals either).

## Guarantees and trade-offs

- The account service remains the only authority. The edge never creates a
  device, never assigns a region and never extends trust beyond 24 hours
  without a fresh answer. A renewal is such a fresh answer, about exactly
  the account and key the edge holds, given only to an authenticated edge
  for devices of its own region (as status answers). It tells the edge
  nothing its key could not already get: that key may create pairing
  tokens, i.e. full sign-ins, for any account of its region.
- Revocation latency: immediate for removals made on the same edge (the
  device mirror is deleted, which ends local trust), at most one background
  status check after the next sign-in, or one 5-minute poll otherwise.
- Nonces issued locally are single-use, bound to their device, and expire
  after 5 minutes; the Head also rejects any challenge answer (local or
  account-service nonce) older than 5 minutes on that socket. A nonce carries
  its issue time and MACs under the edge's secret (`challenge-nonce.ts`), so
  issuing one stores nothing and no flood of challenge starts can void
  another device's pending nonce; only accepted nonces are remembered.
- Every trust change has an epoch: removal / account deletion on the edge,
  revocation, and every stored account-service sign-in answer advance it.
  A renewal (same account and key) is not a trust change and does not
  advance it, so a sign-in in flight still stores its own answer; a
  renewal is dropped if the epoch moved, the row's account or key changed,
  or the row holds an answer at least as recent as the renewal request. An answer
  requested before the latest change is dropped (and a foreground sign-in
  that crossed one fails retryably) so nothing older can revive or
  overwrite newer trust. One exception: if the only change was a newer
  stored answer for the same account and keys (a client retried a slow
  sign-in), the older sign-in completes with that newer answer.
- A device id that the account service now assigns to another account
  retires this edge's old mirror and Pulse state before the new owner signs
  in; ids of an account deleted here are tombstoned and never sign in again.
- Only verdicts about the device itself drop local trust; a bad signature
  from some other socket does not.
- Each edge sign-in log line carries `ms: {total, challenge, sign, verify,
  token}` and `/internal/metrics` exposes `authStages` histograms and
  `auth.localChallenge` / `auth.localVerify` / `auth.localRevoked` /
  `auth.localRenewed` counters.

## Compatibility

- An account service without renewals ignores `renew` and answers no
  `results`: the edge renews nothing and answers age out after 24 hours.
- An edge without renewals never sends `renew`, and its answer is the same
  as before (no `results` key).
- The edge cache table gains `last_used_at` in place on start (existing
  rows: their last answer's time); an older edge can still write the table.

## Deploy order

1. Account service (Tokyo) first: adds `/api/devices/status` (and renewals).
2. Edges (CN): local trust activates at the first successful poll; renewals
   start with the first poll once the account service answers them.
