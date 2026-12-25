# Database access and rules

Every app here runs entirely in a browser: the customer's phone, the counter
tablet, the kitchen screen. There is no server of ours in between. So every
check written in a page is **advice to a cooperating browser** — a PIN prompt, a
role lookup, a confirmation dialog. Anyone who opens devtools can skip all of it.

The Realtime Database rules are the only thing that actually stops a read or a
write. They are the security boundary for this entire project.

## Exporting the rules

The rules are committed at `database.rules.json`. If you change them in the
console, export them again so the file stays the source of truth — otherwise
nobody can review the change, see when it happened, or roll it back, and an
accidental `".read": true` stays invisible until someone notices the leak.

Two ways, easiest first.

### From the console

**Realtime Database → Rules**, select all, paste into `database.rules.json` at
the repo root. No tooling, and it always works.

### Over REST

Rules live at the special `/.settings/rules.json` path on the database itself.
This project's database is in `asia-southeast1`, so it must be that host — the
generic `<project>.firebaseio.com` form will not reach it:

```sh
curl "https://ila-cafe-default-rtdb.asia-southeast1.firebasedatabase.app/.settings/rules.json\
?access_token=$(gcloud auth print-access-token)" > database.rules.json
```

The token needs an account with access to the `ila-cafe` project. Firebase's
own docs describe this path for reading rules; note that `firebase database:get`
is for reading *data* and does not serve `.settings`.

A rules file is JSON **with comments** — Firebase accepts them, and an export
may well contain them. The checks here strip comments before parsing, so leave
them in: they are usually the most useful thing in the file.

The map is derived from the source, including multi-path updates — writes whose
path lives in an object key rather than in `ref()`:

```js
updates[`inventory/stock/${item}`] = increment(n);
db.ref().update(updates);
```

An update can also be handed its object inline, which is the natural shape when
the keys are fixed — the end-of-day reset clears four nodes that way:

```js
db.ref('pos').update({ ledgerEntries: null, bills: null, upiTotal: 0 });
```

Read as a `db.ref()` alone that is a write to `pos`, which is true and useless:
what the rules get reviewed against is which children it clears. Both forms are
parsed for their keys.

Those keys are relative to whatever ref `.update()` was called on, which is not
always the root, so the base is read from the call site. What the map still cannot
place — a key whose prefix is in a variable — it prints at the bottom rather than
omitting, because a map that looks complete and is not is worse than one that says
where it stops.

`npm test` checks that file (see below), so every change to it shows up as a
reviewable diff. `firebase.json` points at that filename, so the **deploy
database rules** workflow — and `firebase deploy --only database` locally —
deploys it.

> **Do not deploy rules that were not exported from production first.**
> Deploying a guess can either lock the café out of its own till mid-service or
> quietly open data that was closed. Export, commit, *then* change one thing at a
> time on top of a known-good baseline.

## What the checks cover

`test/rules.test.js` runs as part of `npm test`. With no rules file it reports
that and does nothing else. Once the file exists it checks:

1. it parses, and has a `rules` root
2. nothing is writable without authentication, anywhere in the tree
3. nothing **sensitive** is readable without authentication — `menu`,
   `settings` and `eta` are public by design because the ordering page needs
   them before sign-in; everything else public-readable is a finding
4. every path the apps actually use has *some* rule that could permit it — an
   unruled path is denied by default, which shows up as a feature that silently
   does nothing

What it **cannot** check is whether a condition is *correct* for a given role.
`".read": "auth != null"` and `".read": "root.child('users').child(auth.uid).child('role').val() === 'admin'"`
both pass every check above, and only one of them is right for `pos/ledgerEntries`.

## Running the rules in the emulator

That gap is what `npm run test:rules` closes. It loads `database.rules.json` into a
real Realtime Database — the Firebase emulator, so it needs Java — and asks what
each role may actually read and write. It runs on every pull request.

```sh
npm run test:rules
```

Identities are unsigned JWTs passed as `?auth=`. **It has to be `?auth=`.** The
emulator treats *any* bearer token in an `Authorization` header as the owner
credential, which bypasses rules altogether: written that way every denial passes
without testing anything, and a database that is wide open reports as one that is
locked down. `Bearer owner` is used to seed, and for nothing else.

The suite has two halves, and they answer opposite questions:

- **Coverage.** Every path an app uses is permitted to the app that uses it,
  derived from the access map so it cannot drift from the code. This is the half
  that makes tightening a rule safe — a change that locks the café out of its own
  till fails here rather than at the counter.
- **The Worker's half of that**, derived from `worker.js` the same way. It matters
  more here than anywhere, because the Worker's reads fail *silently*: `monLoad`
  returns `null` on a denied response without saying why, so a rule that shuts the
  robot out does not break anything visibly — the hourly report just stops finding
  cash-outs, the monthly refit reads no completions, and nothing anywhere says so.
- **Denials, and a table of who can read what.** Written by hand, for the reason
  [`tools/probe-rules.js`](../tools/probe-rules.js) gives: derived from the rules,
  it would agree with them by construction and check nothing. The table states what
  *is* true rather than what ought to be, so closing one of the wide rows below
  fails the suite and brings someone back to update it with the good news.

### The till, and only the till and the owner

`pos` used to grant `.read` to any signed-in role, and a rule cannot be revoked
lower down, so the ledger, the bills, the drawer and the cash-up archive all came
with it — to the bar and the kitchen as much as to the counter. The access map says
neither reads any of it.

Each child is granted on its own now, and the three that carry money are named by
role rather than by a role merely existing:

| node | who |
|---|---|
| `pos/ledgerEntries` | the counter, the owner, and the Worker's hourly report of cash leaving the drawer |
| `pos/unverified` | the counter and the owner |
| `pos/eodArchive` | the owner and the Worker — the till writes the day into it and never reads it back |
| everything else under `pos` | any role |

The same reasoning closed three more: `pushSubscriptions` and `ops/pushHealth` (who
the café's alerts go to, and whether they are arriving) and `upiRouting/totals`
(every account's month). The till still reads `upiRouting/totals/{YYYY-MM}`, because
it needs the running total for the account it is about to charge — it just cannot
list every month.

`gst` was written this way from the start. Invoices are the café's turnover and its
customers' names and GSTINs, so everything under it is the counter's and the owner's:

| node | who reads | who writes |
|---|---|---|
| `gst/settings` | the counter, the owner, the Worker | the owner |
| `gst/counter/{fy}` | the counter, the owner | the counter and the owner, **up by one, never back, never removed**, and only with an invoice at that number in the same write |
| `gst/invoices/{fy}/{seq}` | the counter, the owner, the Worker | created once by the counter or the owner at the counter's new number, dated by the server; after that the owner only, to cancel — number, date, money and token fixed |
| `gst/byBill/{bill}` | the counter, the owner | created once; removed by the owner only, to invoice a bill again |
| `gst/public/{token}` | **anyone with the token** — never the list | created with its invoice, carrying the same number; cancelled by the owner |
| `gst/mailLog` | the owner, the Worker | the Worker |
| `gst/mailSetup` | the owner | `.github/workflows/gst-mail-setup.yml`, with the service account — no rule grants it to anyone |

`npm run test:rules` issues, races and cancels invoices against these in the emulator,
including each of the ways round the numbering, and the deploy probe checks that `gst`,
`gst/settings`, `gst/invoices`, `gst/public` and `gst/mailLog` refuse a stranger.

**`admin.html` and `analytics.html` check the role themselves, in a browser the
holder controls.** That is advice until the rules say the same thing, and now they
do: `npm run test:rules` walks everything those two pages show and fails if any
other role can reach it.

### One row that is still wider than the café needs

**Every role can read `staff`.** It maps `SHA-256(fixed salt + PIN) → name` and the
salt is a literal in the page, so any staff account recovers every PIN in under a
second. It stays open because `pos.html` and `inventory.html` both check PINs
against it. Restricting the read is not the fix anyway — the check happens in a
browser — and the section below says what the real one would be.

## The access map

`npm run access-map` prints every database path the apps touch, who reads it and
who writes it, derived from the source. That is the reference to review the
exported rules against: a rule is right when it permits exactly those and
nothing more.

It is generated rather than written down here, so it cannot drift from the code.

## Roles

`users/{uid}.role` is one of `admin`, `cashier`, `barista`, `chef`. Each app
checks it at sign-in and signs the user out if it does not match. Again — that
check is in the page, so it is advice; the rules have to enforce it.

`inventory.html` is different: it authenticates with a **staff PIN** rather than
a role, against the `staff` map.

## Three things worth looking at closely in the exported rules

These come from reading the code, and each one is a question the rules answer:

**1 and 2 — the two nodes an anonymous visitor can write.** Answered, and checked
on every pull request by `npm run test:rules`.

`orders/pendingWeb` is how web orders arrive and `orders/track` is how a customer
watches one, and the ordering page signs everyone in with `signInAnonymously()`, so
"anonymous" is anyone at all. `orders/track` is world-*readable* as well: for a
while it accepted any JSON of any shape and served it straight back to the internet.

Both now carry a shape. Every field is named and typed, strings are bounded, cart
lines must be cart lines, and `createdAt` has to be the server's own clock so a
record cannot be backdated. Anything not named is refused outright. Against the old
rules, fourteen of the sixteen hostile writes the suite tried at the time were
accepted; none of the nineteen it now tries are.

The shape is checked **on creation**, which is where the whole exposure is: both
nodes let a stranger create and never modify (`!data.exists() || <role>`). That
also means no record already in the database has to satisfy a rule it was not
written to satisfy — the tightening cannot strand what is already there.

**Two fields inside that shape need more than a type, because they are claims about
money rather than facts about an order.** `payment` is the till's record that a bank
credit matched, and `manualPaid` is a named person saying they have seen the money;
between them they are the whole of what decides whether the kitchen starts. Being
merely well-formed, either could be written by the browser placing the order — an
order that arrives already vouching for its own payment — so both also require a
staff role, on creation as much as afterwards. The emulator suite tries exactly that
write from an anonymous browser and expects it to be refused.

A visitor still cannot overwrite or delete somebody else's order, and cannot
enumerate `orders/pendingWeb` at all.

`orders/track` **used to be enumerable**, and that was the largest hole in the
project. The parent `.read` had to be public because a customer scanning a table QR
queried the node by `table`, and a query needs read on the node it queries. So one
unauthenticated request returned every order the café had ever taken — items, table
and time, on a node nothing prunes.

The lookup lives in `orders/tableIndex` now: trackIds and timestamps, and nothing
else. A record is then read by its id, and an id is the only thing standing between
one customer's order and another's — which is what it was always for. `orders/track`
itself is readable by the owner only, for the ETA accuracy report.

**Be precise about what this buys.** A stranger can still ask what is on table four —
the index is readable one table at a time, and table labels are guessable — and read
those orders. That is what anyone standing in the café can see. Two things make it
bounded rather than open:

- the index is public *per table*, never at the top. Public at the top would hand out
  every trackId in one request, which is the same leak rebuilt one level up.
- the Worker prunes entries older than six hours on its hourly run. An index that
  accumulates eventually hands out every id anyway, one table at a time. Nothing
  stored there is anything but derived, so losing an old entry costs a lookup nobody
  makes.

Nothing identifying may be written into a track record either way: the ordering page
and the POS both replace anything that is not a plain table label with the word
"Order" before writing.

**3. `staff` is readable by every signed-in role.**
It maps `SHA-256(fixed salt + PIN) → name`, and the salt is a literal in the
page source. Any staff account that can read this map can recover every PIN in
well under a second, and PINs authorise voids, expenses, withdrawals, tip
payouts and end-of-day. Restricting the read does not fix the design — the PIN
check still happens in the browser and can be skipped — but it removes the
easiest attack. The real fix is to verify PINs somewhere that isn't the client.

## The public surface, and eta/live

The ordering page runs before anyone signs in, so whatever it reads has to be
world-readable. It used to read `orders/active`, `orders/ready` and
`orders/completed` directly, to work out how many orders were ahead, when a pizza
last left the oven, and how fast the kitchen was going.

Those nodes carry every order's items, notes and — for a delivery — the
customer's address, and `ready` and `completed` are never pruned. Serving four
numbers meant publishing the café's whole order history to anyone who asked.

The POS now publishes just those numbers to **`eta/live`**:

```
eta/live: { activeChef, activeBarista, workChef, workBarista,
            lastPizzaOut, tempo, pace: [{at, r}…], heartbeatMs, updatedAt }
```

`pace` is one ratio per recent completion — how long it took against what the
model expects — with no item names, no destination and no notes. The ordering
page still runs its own median, window and smoothing over it, so the estimate is
unchanged; `test/eta-summary.test.js` asserts that both routes produce the same
tempo to within 1e-9.

`activeChef`/`activeBarista` count open tickets; `workChef`/`workBarista` count
the items inside them. Both are published because the saturation curves are fitted
against one or the other and the model says which through `eta/model.loadUnit` —
a ticket of six pizzas and a single espresso are the same number to the first and
six times apart in the second, and it is the second the stations actually feel.
A model still on its seeds says `tickets`; the first refit that re-fits both
saturation curves stamps `items`. Reading the wrong one silently rescales every
saturation lookup, which is why the model declares it rather than the pages
guessing.

`lastPizzaOut` and every `at` in `pace` are **server** timestamps, and every page
that measures against them goes through `.info/serverTimeOffset` rather than its
own `Date.now()`. The kitchen screens write them that way too — `completedAt` and
`orders/ready.timestamp` used to be the tablet's own clock against a server-stamped
`createdAt`, which made every duration the monthly refit learns from
`that tablet's clock minus the server's`.

The POS is the writer because it is open throughout service and already holds
every input. If no POS is open, the node goes stale, and the ordering page checks
`updatedAt` and falls back to a neutral estimate rather than a wrong one.

### Deploy the code before tightening these rules

The rules that close `orders/active`, `orders/ready` and `orders/completed` are
already in `database.rules.json`, but the order of operations matters:

1. **Ship the pages first** (merge to `main`; GitHub Pages deploys them).
2. **Open the POS and let it publish.** Check `eta/live` has an `updatedAt` in the
   Firebase console. Until a POS with this build is open, nothing writes it.
3. **Then** run the **deploy database rules** workflow.

Do it the other way round and the ordering page loses its wait estimate for as
long as it takes a POS to update — the estimate degrades to neutral rather than
breaking, but there is no reason to accept even that.

The ordering page keeps the old direct reads as a fallback for exactly this
window. Once the rules are deployed those reads fail, which is harmless: the
values stay at their neutral defaults and `eta/live` is doing the work.

A page on an older build that reads `eta/live` and finds no `workChef` falls back
to the ticket counts, which keeps its reading on the scale its own curves were
fitted against rather than quoting a busy kitchen as an empty one.

## The robot account, and what refits the ETA model

`eta/model` is not static. The Cloudflare Worker in [`worker/`](../worker/)
refits it monthly from 75 days of completions — per-item base times, the oven
curve, both saturation curves, the quantity curve, cushions and margins — behind
guardrails that reject a refit whose numbers are absurd, and a snapshot at
`eta/modelPrevious` to roll back to. The refit holds the newest fifth of its
window out of the fit and replays both models over it, so a candidate that would
quote the café worse than the model in use is refused rather than shipped.
`eta/recalMeta` records what the last run
did.

That Worker signs in as `robot@cafeila.app`, which is why the rules name that
address explicitly: it is the only identity allowed to write `eta/model`,
`eta/modelPrevious`, `eta/recalMeta` and `payments/incoming`. No browser holds
that credential, and nothing in a page can obtain it.

**Every write the robot needs was granted to it by email; not one read was.**
Reads were all gated on `users/{auth.uid}/role` existing, and a service account
has no `users` entry — so the robot could write `eta/model` but could not read
`orders/completed` to derive one, and could not read `pushSubscriptions` to
notify anyone. `monitor`, the Worker's own alert state, had no rule at all and
fell to the root's default deny. The rules now name the robot on each of those
reads; `test/worker.test.js` extracts the paths from the Worker's source and
fails if one is unreachable.

Two consequences worth keeping in mind when reading the rules:

- A rule that grants `orders/completed` to staff must still admit the robot, or
  the monthly refit reads nothing and the model silently stops improving.
- `pushSubscriptions` is read by the Worker both to notify the owner and to
  address a staff-sent alert. Anything that closes it to the robot turns off the
  recalibration result, the unverified-payment alert, the per-bank alarm, the
  weekly digest *and* every overdue-order push — all of which fail quietly,
  because a push that cannot be sent has nowhere to report.
- `users/$uid` is readable by the robot so the push relay can check the sender's
  role. The parent `users` node stays admin-only, so that grants a lookup by uid,
  never a listing.

**A grant is not a licence to read the node whole.** The robot's reads are the only
ones in this project made on a schedule with nobody watching, inside a runtime with a
hard ceiling on memory and time — and they fail silently, which is the reason for the
paragraph above. Two of them used to take a node entire so that a window could be
picked out of it afterwards: the weekly digest read `pos/eodArchive`, one entry per
trading day carrying that day's whole bills and ledger, to summarise seven days; and
the monthly refit read `orders/completed`, one record per ticket ever cooked, to
derive seventy-five days. Both take the recent end by key now
(`orderBy="$key"&limitToLast=…`, which needs no `.indexOn`), and the refit reports a
window its cap cut short rather than quietly refitting on less evidence than it thinks
it has. `test/unbounded-reads.test.js` sweeps the Worker alongside the seven pages and
fails on a whole-node read nobody has classified.

## The one ops node a browser writes

`ops/cronFailure`, `ops/pushHealth` and `ops/cronHeartbeat` are the robot's, and the
rules name that address explicitly on each. `ops/clientErrors` is the exception and is
worth reading the rule for, because it is the only place a till writes into `ops` at
all: `connection.js` puts an uncaught fault there so that the pages stop failing
silently, and a page's write is authorised by having a staff role rather than by
holding the robot credential.

Two things bound what that opens up.

**An anonymous session cannot write it, and the ordering page reports anyway.** The
rule refuses a customer outright — `root.child('users')` has no entry for an anonymous
uid — and it stays that way, because a node an anonymous token can write is a node
anybody at all can write, on the database that holds the café's takings. That left the
ordering page unable to report anything, which was the worst place for a gap to be: the
only screen a customer touches, where the fault that cost real money happened, and the
one screen with nobody standing over the device.

So the customer's browser posts the fault to the Worker (`action: 'client-error'`) and
the Worker writes the row as the robot. It is the only route there an anonymous token
may use, and it can be, because the caller is trusted with nothing:

- the **key** is computed in `handleClientError` from the text, after the text is
  bounded. If the caller chose it, every row in the node — including every fault a till
  has reported — would be a stranger's to overwrite;
- the **page** is not read from the request at all for an anonymous session. An
  anonymous token only ever comes from the ordering page, and a report claiming to be
  from `pos.html` would send somebody to look at the wrong screen;
- every **string** is cut by `safeText` to the length the rule validates, so a refusal
  from the database on this path is a bug in the Worker rather than ordinary traffic;
- and the **node is capped**. The browser's own limits — eight faults a load, one a
  minute per signature — bind an honest page and nobody else, so a report that would
  CREATE a row is refused once the node is `CLIENT_ERR_MAX_ROWS` long. A row that
  exists is always updatable, so a fault already known goes on counting through a
  flood, and the worst it costs is a node of a size the café chose. Staff reporting is
  untouched: it does not come through this route, and the rule lets a till write
  whether the node is long or not.

**The shape is fixed and every string is bounded**, so a staff account cannot use it as
free storage: `$other` is refused, `message` caps at 300 characters, and the key is a
signature rather than a push id, so a fault that happens a thousand times is one row
with a count on it. The Worker prunes anything not seen for a fortnight
(`pruneClientErrors`), on the same argument as the table index — these are diagnostics
rather than records, and a fault still occurring rewrites its row and comes back.

`test/rules-emulator.test.js` asserts all of this by hand rather than deriving it. The
access map reads the seven pages, and this write lives in a shared script, so nothing
derived would notice a rule that refused it — and a reporter whose write is denied
reports nothing and looks exactly like a fortnight with no faults.

## The staff PIN, and what it now authorises

`staff` maps `SHA-256(fixed salt + PIN) → name`, the salt is a literal in the page
source, and every signed-in role can read the map. Any staff account can therefore
recover every PIN in under a second.

For a long time that barely mattered, because the PIN was not what authorised
anything. `pos.html` pushed ledger entries straight from the browser:

```js
db.ref('pos/ledgerEntries').push(entry);
```

and `pos` is writable by anyone holding a staff role. So a staff member did not need
anyone's PIN to record a withdrawal against a colleague's name — they could write the
entry directly. The prompt was a speed bump in a UI the same person controlled.

**For the three types that take cash out of the drawer, that is no longer true.**
`expense`, `withdrawal` and `tip_payout` are written by the Cloudflare Worker and by
nothing else. The till posts a Firebase ID token and the PIN; the Worker verifies
both, resolves the name from `staff` itself, and writes the ledger line and the
drawer decrement as one atomic update. The rules refuse those three types from every
other identity, so the check cannot be skipped by opening devtools.

The entry now records two different things: `by`, which is what the PIN said, and
`byUid`, which is the account that was actually signed in. A PIN can be borrowed; the
token cannot.

`unpaid_writeoff` is deliberately still client-written. It moves no cash — it records
a bill that was never paid — and it happens inside end-of-day, which has to be
completable when the Worker is unreachable. Blocking a cash-up on a network call
would be a worse failure than the one being fixed. The hourly monitor reports it at
any size, which is the visibility that covers it.

Everything else in the ledger is still the till's to write, on purpose: a sale has to
be recordable when the Worker is down, and putting a network hop in front of the
counter would be a bad trade.

**Stock moved the same way, and further.** `inventory.html` checked a PIN in the page
and then wrote `inventory/stock` itself, so the prompt was advice twice over: it ran
in a browser the person filling it in controls, *and* the write did not need it —
`inventory` was writable by any staff role, so someone covering shrinkage could adjust
stock directly and leave no log line at all. Stock that moved with nothing explaining
it is worse than a log line with the wrong name on it.

`inventory/stock` and `inventory/logs` are written by exactly one page, so unlike the
till there is nothing that has to keep working when the Worker is unreachable — a
delivery can be logged ten minutes later. That is what made it possible to say the
robot is the only writer and mean it, which closes the direct-write hole as well as
the PIN one. The Worker reads the *recipe* rather than being told it, too: a client
that computes its own deductions can under-report what a batch consumed.

That tablet no longer holds the staff map or the salt at all. It used to download
every PIN hash in the café to answer a question it was never the right place to
answer.

### The void, and why it is not the same

The PIN in front of a **void** still runs in `pos.html`. I looked at moving it and
decided against, which is a different answer from "not yet".

A void's record already carries `deviceUid` — the signed-in account, which a borrowed
PIN cannot forge — alongside the PIN's name, so its attribution is already real. And
the thing worth protecting is not the void record: it is `pos/activeTables`, which the
void mutates. Anyone who can open the till can edit a table directly and never write a
void record at all. Moving the *record* into the Worker would not close that; closing
it means putting the Worker in front of every order and every payment, which is a
network hop in front of the counter and a second thing that has to be up for the café
to sell anything.

So the void stays where it is, and what makes it safe is that every one is pushed to
the owner's phone as it happens.

Voiding a settled **bill** shares the name and nothing else. It is the owner's, on
`admin.html`, and takes the bill out of everywhere settling it put it: `orders/history`,
`pos/upiTotal`, `pos/cashDrawer`, `pos/ledgerEntries`, `pos/bills`, `pos/unverified`,
`upiRouting/totals`, `upiReview`, `gst/invoices`, `gst/public`, `security/voids` and
`orders/daily`. That is one update, so that it cannot half-happen, and the database takes
an update whole or not at all: tighten any one of those against the owner and no bill can
be voided. `npm run test:rules` runs the page's own `voidBill` as the owner for that
reason, and checks that the till is refused the same write.

### What `staff` is still readable for

`pos.html` is now the only page that reads it, for that void prompt. Restricting the
read was never the fix — it would remove the easiest attack, not the design — and the
sections above are the design being fixed instead.

## Deploying rules

Actions → **deploy database rules** → Run workflow, and type `DEPLOY`. It runs
the rules suite against the commit, deploys, then reads the live rules back from
`/.settings/rules.json` and diffs them against the file. A run that reports
success has checked that the rules being enforced are the rules in git.

If any check after the deploy fails, the workflow **puts the old rules back** and
re-probes them. The checks have to run after the deploy, since they are checking
the deploy — so without a rollback a rules file that fails them simply stays in
force while somebody reads a failed workflow. It takes a copy of the live rules
before touching anything, and refuses to deploy at all if that copy cannot be
taken: no backup, no change.

It then asks the database the same question from outside, with no credentials at
all — an unauthenticated GET against every path that should be public and every
path that should not, which is the request an attacker would make. A condition can
be exactly what the file says and still permit the wrong thing: rules cascade, and
reading a rule is not the same skill as predicting its effect. The deny list in
[`tools/probe-rules.js`](../tools/probe-rules.js) is written down separately from
the rules on purpose — derived from them, it would agree with them by construction
and check nothing.

Two details of how it asks, both learned the hard way. A public read declared on a
`$wildcard` has no path of its own to request, so the probe substitutes a key that
cannot exist: a miss answers 200 and settles the permission exactly as well as a
hit, without pulling a real customer's order out of the live database to prove a
rule permits it. Asking for the rule path verbatim is not an option — `$` is not a
character Firebase accepts in a key, and the 400 that comes back is neither allowed
nor denied. That went out once and rolled back a correct deploy; `npm test` now
checks every path the probe would request is one Firebase can answer, and the
emulator suite makes those exact requests before anything is deployed.

The other: every node *above* a public one is added to the deny list automatically.
A read granted one level up is the same leak served in a single request, and that
has to hold for a public path added later, not just the ones there today.

Locally, if you have the credentials:

```sh
firebase deploy --only database          # deploys database.rules.json
```

The pages themselves deploy on push to `main` via GitHub Pages. Rules do not —
they are a separate, deliberate step, and they stay that way on purpose. A bad
rules commit deploying itself could lock the till out of the database mid-service
or open data that was closed, with nobody in the loop.

The workflow needs a repository secret `FIREBASE_SERVICE_ACCOUNT` holding a
service-account JSON with rights over the Realtime Database (Firebase console →
Project settings → Service accounts → Generate new private key). If it is
missing, the run stops and says so rather than failing on an opaque 403.
