# ilacafe.github.io

Café Ila runs on this repo: customer ordering, the till, the kitchen screens,
stock and admin. Static pages served by GitHub Pages at **ila.cafe**, backed by
a Firebase Realtime Database.

There is no build step. **A push to `main` is the deploy** — the file in git is
the file the counter loads.

## The pages

| Page | Who uses it | What it does |
|---|---|---|
| `index.html` | customers | menu, cart, web orders, order tracking |
| `pos.html` | cashiers | the till: tables, split bills, cash and UPI, tips, cash-up |
| `barista.html` | bar | kitchen display for drinks |
| `chef.html` | kitchen | kitchen display for food |
| `inventory.html` | staff (PIN) | prep logs, deliveries, stock |
| `admin.html` | owner | menu, prices, staff, accounts, refunds, UPI routing |
| `analytics.html` | owner | sales history, demand model, cash-up archive, Worker health |
| `sw.js` | — | push notifications, and caches the app shell |
| `build-check.js` | — | tells a screen that has been open all day that a newer build exists |
| `qr.js` | — | draws the UPI payment code, on the till and on the customer's phone |
| `invoice.html` | customers | a GST invoice, opened from the link the till sends |
| `gst.js` | — | GST invoices: the tax in a bill, the serial numbers, the document, the register |

Each page is self-contained: its own HTML, CSS and JavaScript in one file, with
Firebase loaded from a CDN. Sign-in is Firebase Auth; the role in
`users/{uid}.role` decides which pages an account can use.

## How it fits together

Three moving parts, and the boundaries between them are where the surprises live.

```
  customer phone            staff tablets                 kitchen screens
  index.html                pos.html / admin.html         chef.html / barista.html
        |                          |                              |
        +--------------+-----------+--------------+---------------+
                       |                          |
             Firebase Realtime Database    ila-push (Cloudflare Worker)
             the only security boundary    the only code not in a browser
                       |                          |
                       +------------+-------------+
                                    |
                              robot@cafeila.app
                        writes eta/model, payments/incoming
```

**Every page is a browser.** There is no server of ours between a till and the
database. Every PIN prompt, role check and confirmation dialog is advice to a
cooperating browser — anyone who opens devtools can skip all of it. The database
rules are the only thing that actually stops a read or a write, which is why
[`database.rules.json`](database.rules.json) matters more than any page does.

**One component is not a browser.** The Cloudflare Worker in [`worker/`](worker/)
holds the `robot@cafeila.app` credential and is the only thing that can refit the
ETA model or record a bank credit. It is also the only place a secret can live.

### Taking money

Every payment the café takes is the same shape: **a UPI code, on a screen, scanned
by a camera on a different device.** At the counter that is the till's screen and
the customer's phone. For a takeaway or delivery ordered from `index.html` — which
is prepaid, because an uncollected order costs food and a slot — it is the
customer's own screen and a second phone, with the UPI ID printed under the code
for anyone who only has one.

There is exactly one thing that does not work, and everything above is shaped
around it: **a `upi://` link fired from a web page cannot pay us.** From a page it
is an NPCI *Intent* (initiation mode 04), and OC/76A bars mode 04/05 to a P2P
payee — the app opens, the customer enters their PIN, and the payment is refused.
No amount of rebuilding the string changes that. So no page here offers to open a
UPI app on the device it is running on. Collection used to be handed to a WhatsApp
message carrying a `upi://` link, on the theory that a link tapped inside a native
app completes. It never could: WhatsApp only makes `http(s)` links tappable, so the
`upi://` arrived as plain text, and opened any other way it is the same Intent to a
personal (non-merchant) VPA and is refused all the same.

What a personal VPA *can* take is a QR — and that includes a QR saved to the phone
and picked from the gallery inside the UPI app, which is how a customer with one
phone pays. So the till's bill screen has **Send Pay Link**, for a customer who is
not at the counter: it sends the bill over WhatsApp with an `https://ila.cafe/pay.html`
link, and the UPI ID and amount as plain text. WhatsApp makes an `https` link tappable,
but it can leave one inactive when it comes from a number the customer has never
messaged, until they reply — the message says so in a line, and the plain-text ID and
amount are a complete way to pay regardless. `pay.html` shows the code,
saves it to the phone in one tap, and offers the UPI ID to copy. It reads the VPA from
the link, and refuses any VPA that is not in the café's own `settings/upiList`, so the
page cannot be used to put somebody else's account under the café's name.

The VPA the link names is written onto the table (`payLink`), and the till's UPI
screen reuses it when opened for the same amount — otherwise a fresh pick could land
on another bank and the watcher's bank filter would refuse the very credit the link
produced. Web orders use the code in the customer's own app instead.

**A link's amount is its name.** A bank credit carries no order id, so the till matches
on amount, bank and time — and none of those can say whose a ₹450 is. A counter payment
gets away with it because it lands while its own QR is on screen; a link's lands with
nothing waiting for it. Both earlier designs for deciding whose it was (reserve it for its
table; have staff confirm it) sent somebody's money to the wrong bill in some ordinary
sequence. So a link asks for the bill **less 1–49 paise**, unique among the links
that are out — ₹449.63 for a ₹450 bill — and bank alerts keep paise, so the credit says
exactly which link it answers. The café gives up at most 49 paise a link.

- `sweepPayLinks` books such a credit to its table the moment it lands, on whichever till
  hears it first (an exclusive claim, then the table's own transaction, which also refuses a
  link already answered), and the bill closes or is paid down by itself. A table closed in
  the meantime gives the claim back.
- `amountFits` is the rule every matcher now uses: a whole-rupee credit fits within 50 paise
  as it always has, but a credit with paise fits **only its exact amount** — nobody scanning a
  ₹450 code pays ₹449.63. That alone keeps a link's payment away from every counter QR, web
  order and the reconciler, and it stays theirs-to-ignore after its table has closed.
- "Settle without bank confirmation" on a bill with a link out says the link books itself.
  If staff settle by hand anyway, the ledger line records the link's amount (`linkAmounts`),
  and the reconciler may pair the link's late alert with that line and no other.
- A reminder for the same bill is the same link (same amount, first send time); a new link
  after the bill changed gets its own amount, alongside the old one.

A customer who ignores the paise and types a rounded amount by hand is matched like any
other payment, which is how every payment was matched before pay links existed.

`qr.js` is the encoder both pages draw with — one implementation, because a wrong
QR is worse than a missing one: it scans, and it pays the wrong thing or nothing.

The ordering page picks the VPA off `settings/upiList` (the weighted routing list —
picking from it uniformly *is* headroom-weighted routing) and writes it onto the
order together with `billedAt`, the moment the customer was shown a code, in the
same push that creates the order. It has to be the same push: under the rules
an anonymous browser may create an order and not touch it again. The till's matcher
requires both fields, and refuses to match an order that has neither — without them
an order would match a bank credit on amount alone and could take money belonging
to another bill.

**That VPA is written by a stranger's browser**, so the matcher does not take it on
trust either: it also refuses any order billed to a VPA the café does not hand out.
Without that, anyone could push an order billed to a VPA of their own, never pay,
and wait — `upiBankMatch` cannot catch it, because an unknown VPA is not in
`upiRouting/config` and that filter fails *open* by design. The next genuine payment
of the same amount would be booked against their order and the real one left
unverified.

Nothing about the *staff* side of this is automatic. The till shows a live
paid/unpaid badge per web order and the customer's phone number to call.

**Nothing is made before the money is confirmed.** A prepaid order has no table to
settle at afterwards, so one that is cooked and never paid for is the food, gone.
This used to be a confirmation box with an OK on it, and a box in the way of a queue
gets cleared — that is what a dismissible warning *is*. It is now a refusal, with
exactly two ways past it, and both mean somebody has seen the money:

- **the bank credit matched** — the sweep books it, the badge turns green, nobody
  had to decide anything; or
- **a named person confirmed it**, with the bank app or the customer's own phone in
  front of them. From the till ("Payment received", behind a staff PIN) or from
  `admin.html`. It writes `orders/pendingWeb/{id}/manualPaid` with the name on it,
  and the sale still goes to the ledger **`unverified`** — a person saying they saw
  the money is not the statement agreeing, and the difference is kept. The
  reconciler flips it when the credit turns up; the Worker's 2-hour check asks about
  it if none ever does.

Both write `orders/track/{id}/paymentVerified`, which is the only thing that tells
the customer's phone. When a credit lands after the order has left
`orders/pendingWeb`, the ledger reconciler is what notices, and it flips that flag
too — otherwise the books would settle and the customer would never be told.

**Blocking is only affordable because the wait is short and visible.** Three minutes
after the customer was shown a code, an order with no confirmed money pushes a
notification to the owner carrying the amount, the address, the phone number, **and
the VPA it was billed to** — the café rotates several accounts, and without that,
answering "has this arrived?" starts with working out which bank app to open. It
opens `admin.html`, which lists exactly these orders with a confirm button on each.
That screen is the point: until it existed a held order lived on one screen only,
the Web Orders modal inside the till, so releasing it meant standing at the counter
— impossible for a delivery, and slow for a takeaway. The person who can answer the
question is the one holding the bank app, and this is what they have on their phone.

**Two clocks on every credit.** `at` is when the Worker ingested the bank's alert;
`bankTime` is when the bank says the money moved, parsed out of the alert. The feed
is ordered by `at`, because arrival order is what a "newest 60" window means. Every
question about whether a credit *belongs* to a sale uses `bankTime` — a bank alert
can queue for hours, so on `at` alone a late credit looks far from its own sale,
and, worse, a payment made before the customer had even ordered looks like it could
be theirs. `bankTime` is null whenever the Worker was not certain of the format,
and every reader falls back to `at`, so an unrecognised format is not a failure.

**Caps: a month, and a financial year.** Each UPI ID can carry a monthly cap, a
yearly cap, both, or neither (Admin → UPI Routing). The year is the Indian financial
year, 1 April to 31 March, because that is the year every bank and tax limit an
account is held to runs on. There is no stored yearly total: it is the sum of the
monthly ones under `upiRouting/totals/{YYYY-MM}`, so correcting a month corrects its
year and the two cannot drift. A monthly cap stops an ID until the 1st; a yearly cap
stops it until 1 April. Before that a yearly cap is **paced** — what is left of the
year is shared evenly over the months left of it, and that share is the ID's headroom
this month — so an account with a big yearly cap does not take most of the money in
April and drop out by summer. An account ahead of its pace stays in rotation at the
back of the queue. The weighting is computed in two places, the till after every
payment and the admin screen while it is open, because both publish `settings/upiList`;
`upi-yearly-cap.test.js` holds both copies to the same answers. The till only reads the
year's months when some ID actually has a yearly cap, and pushes at 80% and 100% of
one as it does for a month.

### GST invoices

A tax invoice for a bill, from `gst.js` — one implementation for the till, the owner's
screen, the customer's link and the accountant's monthly email, so no two of them can
disagree about a paisa. **Menu prices already include GST**: an invoice adds nothing
to the bill, it takes what the customer paid and shows how much of it was tax (5%,
2.5% CGST + 2.5% SGST, SAC 996331 by default; both are settings). CGST and SGST are each
rounded once, so they are always equal and taxable + CGST + SGST is the total to the
paisa. A restaurant's place of supply is where it is (IGST Act s.12(5)), so there is
never IGST.

**When one is issued.** Admin → GST Invoices chooses what is invoiced without anybody
asking — *bills paid by UPI into the accounts ticked there* (the default: ILA's
current account), *every bill*, or *none*. Whatever the setting, a customer who asks
gets one: the till's **History → GST Invoice**, with their name, GSTIN and address if
they want them on it (a GSTIN is checked against its check character before anything
is printed), or **Invoice a past bill** on the owner's screen. A bill is invoiced
once and **whole**: one paid partly into the current account and partly in cash gets
one invoice for all of it, and a tip is not part of it.

For that, each UPI payment records which account it went into on the table itself
(`_via`, beside `_pays`), because the till that closes a bill is the one that issues
its invoice and it may not be the till that took the UPI. The close then uses one key
for the bill everywhere — `orders/history/{key}`, its line in `pos/bills`, and
`gst/byBill/{key}` — so asking from History tomorrow finds tonight's invoice rather than
issuing a second. A till that could not issue at the close says so, and the owner's
list of past bills marks any bill paid into a ticked account that has no invoice.

**Numbers.** `PREFIX/YY-YY/NNNN` (`ILA/26-27/0001`), consecutive through the financial
year and restarting in April (Rule 46: at most 16 characters, unique for the year).
`gstIssue` — the same function on the till and the owner's screen — writes the year's
counter, the invoice, the bill's index and the customer's copy in **one** update, and
the rules refuse it unless the counter moves up by exactly one to the number the
invoice is written at, the invoice is dated by the server, and the bill has no invoice
yet. Two tills issuing at once cannot share a number or leave a gap: the second is
refused and takes the next. An invoice is never deleted or rewritten; the owner can
**cancel** one, with a reason, which keeps its number, date and money, marks the
customer's copy cancelled, and can free the bill to be invoiced again with a new number.

**The customer's copy** is `gst/public/{token}`, a 20-character random token that is
the whole of the link (`invoice.html?t=…`) the till sends over WhatsApp. It is readable
by whoever holds it and cannot be listed. It carries what the customer asked to be
printed and not their phone, who issued it, or which of the café's accounts was paid.

**The accountant.** On the 1st of each month, from 10am IST, the Worker emails the
month just ended to the CA's address in the settings: the sums in the body, the
register as a CSV, every invoice in one printable file. **Email this month now** sends
any month on demand. It goes through Cloudflare Email Routing, which only delivers to
verified addresses; `.github/workflows/gst-mail-setup.yml` registers the CA's address
(typed once in Admin, never printed — the repository is public) so that Cloudflare emails
them a link to confirm it, and sets the Worker's sending address. See
[`worker/README.md`](worker/README.md#gst-invoices-to-the-accountant). `gst/mailLog`
records what went, `gst/mailSetup` how far the setup has got, and the owner's card shows both.

Everything under `gst/` is the cashier's and the owner's, as the ledger is: the bar,
the kitchen and the stock screen cannot read the café's turnover or its customers'
GSTINs. **Deploy the rules before relying on this** — until they are, the database
refuses `gst/`, the till issues nothing (quietly), and the owner's card says why.

**Three things deploy separately**, and forgetting this is the most common way to
be confused by this repo:

| what | how | when |
|---|---|---|
| the pages | push to `main` | immediately, via GitHub Pages |
| the database rules | the **deploy database rules** workflow, by hand | never on a push |
| the Worker | push to `main` touching `worker/` or `gst.js` | via GitHub Actions |

## Running it

Open the files. There is nothing to compile and no dev server needed — though a
static server avoids `file://` quirks:

```sh
npx serve .
```

Everything talks to the live database, so treat the till pages as live.

## Tests

```sh
npm install
npm test              # syntax, settlement, pricing, QR, rules, Worker
npm run test:browser  # loads the real pages in Chromium (needs a browser download)
npm run test:rules    # runs database.rules.json in the Firebase emulator (needs Java)
npm run test:compat   # the real Firebase SDK, in a browser, against the emulator
npm run access-map    # prints every database path each app reads and writes
npm run bump          # moves every page and build.json to a new build
```

The suites read the real functions out of the pages rather than a copy, so they
cannot pass against code that no longer ships. They cover the parts where a bug
costs money:

- **syntax** — every page parses. With no build step, a syntax error otherwise
  reaches a till and the page silently never starts.
- **settlement** — paying a table cannot erase an order added at the same
  moment, and the archive matches what the server holds.
- **pricing** — a web order is priced from the menu, never from the numbers the
  customer's browser sent.
- **QR** — the payment code is checked against a reference encoder, decoded back
  by an independent decoder, and rendered on both real pages with the network off.
  The customer's page is checked for one thing more: the UPI ID and amount printed
  beside the code are the same payment the code encodes.
- **rules** — see below.
- **Worker** — no secret is ever a literal in `worker/worker.js` (the repo is
  served raw, so that file is public), the recalibration route is not gated by
  the secret the public pages carry, and an unset binding fails closed.
- **analytics** — the page fetches the date range it is showing rather than every
  bill ever recorded, and no read pulls an append-only node whole.
- **third-party** — every external script names an exact version, comes from a
  known origin, and is actually used by the page that loads it. CI additionally
  fetches each one and verifies its SHA-384 against the live file.
- **table cache** — a till reloaded during a wifi drop restores the open tables
  rather than showing an empty floor, and refuses a cache old enough to be
  yesterday's.
- **build freshness** — every screen staff leave open carries the build it was
  deployed as, and that stamp matches `build.json`. The browser suite goes further
  and loads each of those pages with a newer build.json in place: the banner has to
  appear, name the new build, and be tappable rather than sitting underneath the
  sign-in overlay.
- **manifest** — the ordering page is installable and its share card points at an
  image that exists, at the size it claims. Both fail silently in a browser.
- **accessibility** — on the customer page, everything clickable is reachable from
  a keyboard, every field has a name, and the wait estimate announces itself.
- **dialogs** — every overlay here said `aria-modal="true"`, and nothing made that
  true: aria-modal is a claim about the accessibility tree and nothing else. Opening
  one left focus behind it, so Tab walked down into the sixty rows of the menu
  underneath, where + and - were still live buttons beneath an overlay covering them.
  The till was the same shape with more of it — fourteen overlays over a floor plan of
  live table buttons, and no Escape key on a device cashiers type into all day. Focus
  now goes in, Tab stays in, Escape gets out, and closing hands focus back to whatever
  opened it. Two dialogs are held out of Escape on purpose and the suite checks that
  too: the customer's payment screen is the one telling them what they owe, and the
  till's UPI screen is in a customer's hands while they scan.
- **touch targets** — the + and - on the ordering page are how every item the café
  sells gets into a cart, and they were 32px and 26px wide with a 24px count between
  them. A thumb is about 45px across, so the tap that misses lands on - when it meant
  +, on a control whose only feedback is a number moving by one in either direction.
  The drawing is unchanged — a 44px button on every row would double the height of a
  sixty-row menu — and the target is not. The suite asks the browser what is hit at
  each point rather than measuring the button, because the button is the part that was
  deliberately left alone.
- **the focus ring** — all seven pages set `outline: none` on their text fields and
  none of them replaced it, so on a tablet signed in from a Bluetooth keyboard there
  was nothing to say whether the next keystroke was going into Email or Password. This
  is asked of a browser and not of the file, because the first version of the fix was
  in every page, correct, and beaten: `#login-box input` carries an id, which outranks
  a bare `:focus-visible` wherever it sits. A source check found the rule and passed;
  the page still had no ring.
- **contrast** — pure white on the brand brown `#8D6E52` is 4.68:1, and AA asks 4.5.
  That 0.18 of margin means there is no such thing as legible dimmed white on this
  background: at 0.8 it is 3.65, at 0.7 it is 3.19, at 0.6 it is 2.77 — under the bar
  for large text as well as body. The pages used opacity as their only device for
  hierarchy, 226 declarations of it, so a browser audit found 47 distinct failing text
  styles: "No Orders" on the kitchen board at 2.39:1, every KPI label on analytics at
  2.77:1, and the sign-in error at 3.36:1 — the one line on that screen that has to be
  read, at full opacity, and no red fixes it because the lightest pink that would pass
  on this brown is white. The brand does not move. Hierarchy is size, weight and
  letter-spacing now; what genuinely has to recede sits on a darkened chip, which
  lowers the surface under it and buys back what dimming spent; and state that used to
  be said by fading — sold out, voided, paused, already paid — is said in words. This
  is asked of a browser because the cascade is the whole question: inherited opacity
  multiplies down the tree, a chip is a semi-transparent layer that has to be
  composited rather than skipped, and none of that is visible in the file. A second
  check reads the source, because most of these pages build their rows from data that
  never renders in a test, and the rule those rows broke is stateable without them.
  The build stamp is the one exemption, and it is not a free one: it is a version
  string nobody reads while using the page, so it stays a ghost in the corner — on the
  condition that hover, focus or a touch brings it to full white, which the suite
  checks rather than takes on trust. Faint was always right; unreadable when you
  finally look was the bug.
  That second, source-reading check was itself line-shaped for a while, and three kinds
  of dimming walked straight past it: it wanted a whole rule on one line, or the word
  `style=` somewhere on the line, and this codebase writes neither of those most of the
  time. So `#provisional-note` — the line that says the prices on the till came off a
  cache — sat at 3.36:1 because its rule was two lines long; the web-order count was set
  to `opacity 0.5` from JavaScript whenever it read zero, which is the one number on the
  dashboard that says nothing is waiting; and a hidden menu row in admin was faded whole
  by a style STRING built in JS, taking its name, its price and all three of its buttons
  to 2.8:1 with it. The scan reads structure now — every rule in every `<style>` block
  however many lines it spans, and every opacity a script assigns or writes into a style
  string, in the shared scripts as well as the pages. The last of them was in
  `dialogs.js`, dimming a disabled control's own value: the role dropdown on your own
  account row, where the value it is showing you is the whole reason the row is there.
  A placeholder is text too, and nothing had ever said what colour it should be — which
  leaves the browser's, `#757575`, which on `#8D6E52` measures 1.02:1. Not dim: the same
  colour as the background to two decimal places. The sign-in box has no `<label>` by
  design (the form lives in a `<template>` so iOS cannot find a password field on a till
  that is already signed in), so the placeholder is the whole of what a sighted person
  has to go on, and on all six staff pages it was invisible. There is no quieter white
  that is still legible on this brown, so the field is darkened instead — the chip trade
  again, one level down: the hint comes to 4.92:1 and what you type stays at 7.24:1, so
  the hierarchy survives and both can be read. The suite asks the browser for the
  resolved `::placeholder` colour against the field's own composited background, and
  opens the modals before it looks, because most of these fields live in one and a
  closed modal is `opacity: 0` — which would have measured every hint against the page
  instead of the field and quietly reported the wrong number.
- **reflow** — `.logo` was capped with `max-width: 350px`, which caps it against
  nothing: at a 320px viewport a 350px cap is still 350px, so the ordering page, the
  till and admin each carried 50px of horizontal scroll. It reads as a small-phone
  problem and is not one — browser zoom shrinks the layout viewport, so a customer at
  200% on an ordinary phone has about 195px, and the person who zooms in because they
  cannot read the menu is the person the menu then slides under. `analytics.html` had
  already been fixed and the three pages that needed it most never got it. Underneath
  it, `.container` at `width:90%; padding:20px` with no border-box came to 328px
  inside 320. The suite also holds the viewport meta, which is the same question from
  the other end: `admin.html` blocked pinch-zoom outright, and a page must either
  declare `viewport-fit=cover` AND pad content back out with `env(safe-area-inset-*)`
  or do neither — admin used the insets with no cover, so they had never resolved to
  anything but zero, and the kitchen boards declared cover with no insets, so a board
  mounted landscape on a notched tablet could sit its left edge under the camera.
  Last, REG and LRG on the sized-drink rows are a separate grid from the rows they
  label: both asked for the same tracks and resolved differently, because only the row
  has content with a minimum width. The right edges matched by luck, so LRG looked
  fine while REG sat 19px into the Large column. Pinning both to the same tracks only
  half-fixed it — `1fr` floors at its content's minimum, and the header's content is
  0.8rem uppercase against the row's 1.1rem item name, so a long enough name pushed the
  row's first track past the header's and the two drifted apart again. `minmax(0, 1fr)`
  lets the name wrap instead, which is what a 320px screen wanted anyway.
  The suite also holds the till's sticky category strip, which it has now had to be
  taught twice. The strip is a bar across the screen living inside a container that is
  `width: 90%` with `padding: 20px`: between it and the edge sit TWO insets, and the
  first fix cancelled one. Five ordinary category names — PIZZA SIDES COFFEE BEVERAGES
  DESSERT, 362px of chip — still wrapped onto two lines inside a 350px strip on a 390px
  phone, and the check written to catch that passed, because it asked whether the strip
  filled its container and it did. It asks about the screen now, and the stub menu
  carries the café's own category names rather than five short invented ones that fit
  anywhere. Twice was not the end of it: `-5vw - 20px` assumes the gutter beside the
  container is always 5vw, and `.container` is also `max-width: 600px`, so from 666px up it
  is not — on an 820px iPad in portrait the strip came out 682px, wider than the 600px menu
  it heads and narrower than the screen. Neither. `50% - 50vw` is right at every width
  because it never needs to know how wide the container is. And above 900px it must not
  bleed at all: the till becomes two columns, menu left and live order right, and a strip
  that spans the screen spans it ACROSS the other column — 54px into it on an 11-inch iPad,
  painting out the word CURRENT in CURRENT ORDER with an opaque background at z-index 900.
  Nothing caught that because nothing above 430px had ever been measured, so the suite now
  stands the till up at three tablet widths and asks the question only a second column can
  raise: does the strip stay in its own? The note left beside that fix — that this media
  block comes FIRST in the sheet, so at equal specificity every declaration in it loses
  to the rule further down — was written about `top`, and the line directly under it was
  doing the same thing and was not noticed: `#cart-banner { display: none }` lost to the
  banner's own `display: flex` 200 lines later, so on a tablet till the white checkout
  bar still slid up across the bottom of the menu, 78px of it, while the side rail beside
  it was already showing the same total and the same SEND ORDER. Both overrides live
  beside the rules they override now. Last, the notch: with `viewport-fit=cover` the page owns the strip of screen
  behind the clock, and the till pins its category strip below it, so the menu scrolls up
  through the gap and something must be painted over it. Something was — a fixed band at
  z-index 950 — and on the till it painted nothing: a photograph from an iPhone 13 has a
  menu row legible across the top 47px, that phone's inset to the pixel. The band was
  `body::before`, and the till is the one page whose `<body>` is a flex container, where
  `::before` generates a flex item that `position: fixed` then has to take back out of
  flow; `admin.html` carries the same rule on an ordinary `<body>` and has never been
  reported. It is a plain fixed `<div>` now, and the band was then checked on the iPhone
  it bled on and is clean — so the mechanism is confirmed, not inferred. Chromium paints
  both versions, so nothing here can reproduce the failure; what the suite holds is the
  half that is checkable, by reading the pixels of the top 47px while the page scrolls
  under them, plus the rule the photograph bought and the phone confirmed: no page covers
  the notch from a flex container's pseudo-element. `admin.html` keeps its `body::before`
  because its `<body>` is not a flex container, which is the whole of why it works; the
  check fails the moment any page has both.
- **target size** — every interactive control on every page has to be at least 44px in
  both directions, measured by hit-testing rather than by reading its box, so a target
  widened with a pseudo-element counts at its real size. This started as the customer's
  + and -, and the widening caught two things a narrower check would not: the till had
  the same 32px control and never got the fix, and where it HAD been attempted the
  pseudo-element pinned the target to the button's own width, so it was fixed in one
  dimension and not the other. The suite also refuses to pass on coverage it did not
  get — with the till's modals left closed it examined one control of forty-nine and
  reported clean, so each overlay is opened in turn and a floor is asserted.
- **on-states are visibly on** — the till's category strip stopped highlighting
  anything, and nothing broke to make it happen. `setActiveChip()` went on adding and
  removing `.active` exactly as before; what changed was underneath it. The highlight
  had never been a mark on the active chip — it was the absence of a dim every OTHER
  chip carried, `opacity: 0.6`, and the contrast pass removed that dim because white
  on this brown clears 4.5:1 with almost nothing spare, so 0.6 put every category the
  cashier was not on below the line. Removing it was right; removing it while leaving
  `.cat-chip.active { opacity: 1 }` behind left a rule that still matched, still
  applied, and resolved to the value the chip already had. No selector failed, no
  element went missing, nothing appeared in the console. So the suite looks the way a
  cashier does: it photographs each control off, photographs it on, and requires the
  two images to differ — with a control shot first, because two photographs of an
  unchanged control must match or the comparison is not evidence. What the difference
  is — a rule, a fill, a weight — is a design decision and none of the suite's
  business; that there is one is not. The chip is marked now rather than the other
  five dimmed: a 2px rule beneath it, the same idiom the stock page's tabs already use.
- **inside the box that holds it** — reported from the counter as "admin elements are
  bleeding", and it was literal. A flex item is `min-width: auto` unless something says
  otherwise, which means it refuses to become narrower than its own content — and every
  row on these pages is a flex row. A `<select>` with "Barista" in it, an email beside a
  ✖ button, "Save Recipe" sharing a line with another button: each one held its row open
  and hung over the right-hand edge of the card it lives in, by up to 233px, and gave
  admin a horizontal scrollbar at 390px as well as 320. It is the same defect in a dozen
  places, so the suite asks the question once, of every element on every page: is your
  border box inside your parent's content box? A child that means to hang out says so
  with a negative margin — the till's category strip is full-bleed exactly that way —
  and nothing else may. It needs a browser because whether a row overflows depends on
  the text in it and the font it is set in, and it needs DATA because the account rows,
  the menu rows, the kitchen tickets and the ledger lines do not exist until the
  database answers: a suite that loads these pages against an empty stub sees the shell,
  and the shell was fine. The stub here answers with a café's worth of plausible content,
  including one deliberately long email, because the rows that broke broke on their
  contents. One of the overflows was not a flex problem at all: admin styles its fields
  by listing input types, and `email` and `tel` were not on the list — and a type the
  list does not name gets nothing, no width, no box-sizing, no font. "Email (used to log
  in)" on the Create Login form was a raw browser control in Arial at its own default
  width, 41px outside the form group it sits in, looking like a field from a different
  page because in styling terms it was one. The customer's phone field on the ordering
  page was the same story with a hand-rolled inline style that had no box-sizing, so
  `width: 100%` plus 12px of padding hung it 26px outside its step at every width.
  The other axis is in the same suite and fails differently: a box that clips vertically
  does not push anything over an edge where you would notice, it stops drawing. The
  till's split-bill card did that — on a 320x568 screen its pinned head and foot alone
  came to 580px in 550px of room, so `overflow: hidden` threw the last 30px away and ✖
  CANCEL sat at 596, off the bottom of a modal with no way to close it and nothing to
  scroll. So the second check walks every control anyone is meant to press and asks
  whether a clipping ancestor with more content than room has put it out of reach,
  counting a control that is PARTLY under the lid: CANCEL began 30px above the edge and
  ended 16px below it, and a check that asked whether the whole button had fallen off
  would have watched the bug go past.
- **the mark on the category you are in** — the till's category strip lost its highlight
  again, in a way the on-states suite above could not see: nothing about the class
  stopped being visible, the class stopped being there. Tapping a chip marks it and
  starts a smooth scroll, and the spy that keeps the mark in step with scrolling is
  locked out for 900ms so it does not fight that animation. Separately, any change to
  the menu re-renders it, and the render rebuilds every chip from scratch — leaving
  `posSpy()` to put the mark back, which inside those 900ms is the one thing it will not
  do. A render landing in that window cleared the highlight and nothing restored it
  until the next scroll: tap BEVERAGES, and the rule underneath it appears and then
  quietly goes out. The window is not narrow either — `renderPOSMenu` runs on every menu
  edit, every stock toggle, every reorder and every reconnect, all of which happen while
  the till is open, next to the iPad the menu is edited on. The render restores what it
  just painted over now, and the spy still has the last word on the next scroll. The
  suite drives the page's own renderer and the page's own jump handler and asks the
  strip what it is showing, at the moment the two used to collide.
- **nothing to read sits in iOS 26's blur** — the same strip, reported a third and a
  fourth time: soft and blurred, on the installed till. That one is not ours. iOS 26
  draws a blur of its own over the top of a home-screen web app that runs under the
  status bar — across the status bar and fading out 32 to 40pt below it, by the
  measurements of the projects that hit it first — and the strip is pinned exactly there.
  No CSS property or meta tag turns it off, and a solid band under the status bar does
  not stop it. The first fix removed `black-translucent` so the page would start below
  an opaque status bar instead; it was right, and it reached nobody, because iOS reads
  that tag when an app is *added* to the Home Screen and every till was already
  installed. So the pages stopped waiting to be reinstalled. `--top-edge` is where
  content may begin: the safe-area inset plus `--blur-clear`, which is 36px in exactly
  one situation — an iOS home-screen app (`navigator.standalone`) whose page is under
  the status bar (the inset is not zero) — and 0 everywhere else, including an app
  installed since, a browser tab and Android. The strip, the live-order rail, the
  toasts and the offline bar all hang off it, and the band over the status bar runs
  down to meet the strip so that what the blur falls on is flat brown. The band also
  takes hits now: WebKit decides whether to blur the top edge at all by hit-testing
  for a fixed, full-width, plainly coloured box there, and `pointer-events: none` is
  a box a hit test does not find. **No browser here draws that blur**, so the suite
  cannot see "sharp"; `top-edge-browser` holds the geometry instead — with a real
  safe-area inset asked for from Chromium — in all three situations, and the
  hit-test rule as WebKit's source states it.
- **the connection, said out loud** — every device here is on café wifi: two tills, two
  kitchen boards, the stock tablet, and a customer's phone at a table. Not one page had
  a line about losing that connection — no listener, nothing, on any of the seven. The
  failure is silent by construction: the Firebase SDK keeps the last data it received on
  screen and holds new writes in memory, so a disconnected till looks completely normal
  — the bill reads, the buttons press, the totals add up — and a kitchen board shows the
  tickets it already had and none of the ones sent since. Both are indistinguishable from
  a quiet ten minutes, and the first anyone knows is a customer asking where their food
  is. `connection.js` watches `.info/connected`, which is the database's own answer and
  the only one worth trusting: `navigator.onLine` knows whether the device has a network
  interface, which stays true for a phone attached to a wifi router whose uplink is down,
  and that is the shape of most café outages. The bar waits 2.5 seconds before appearing,
  because that signal is false for the first moment of every load and flickers on any
  blip, and a bar that flashes on every open is one everybody learns to ignore. The suite
  drives the real signal through all seven pages and asks whether something a person
  would SEE appears — painted, on screen, with words in it — then whether it goes away
  again, because a warning that outlives the fault is the same bug.
- **late, in words** — an overdue ticket was a red border, a red tint, a red elapsed time
  and a pulse: four signals, every one of them colour or motion. Reduce Motion correctly
  stops the pulse, which leaves a cook with colour alone — the case WCAG 1.4.1 exists
  for, and also just hard to read on a tablet across a kitchen, under glare, with a red
  tint at 15% over brown. The elapsed time now leads with the word.
  The colour half was still wrong for a long time after that. `rgba(255,77,77,0.15)` is
  a PALE red: it lifted the card's background from 120,94,70 to 158,105,81, so becoming
  urgent cost the ticket contrast on every line it carries — and the elapsed time on top
  of it was `#ff6b6b`, which against that lifted background measures 1.65:1. "LATE ·
  22m / ~8m" was the least legible text on the board, on the only ticket anyone needed
  to read at a glance. The wash is a dark red now, same hue and same alarm, and the
  elapsed time is white — the rule this repo already reached for `#login-error`: on this
  palette nothing tinted towards red clears AA, so the red is carried by the border, the
  wash and the pulse, and the text is simply readable. The notes line went the same way
  and for a larger reason: `#ffcc00` on its own tinted background is 3.41:1, and "no
  onion", "nut allergy", "extra hot" is the one thing on a ticket that has to be read
  exactly. White text, and the yellow is the rule down its left edge.
- **the keypad a number asks for** — nothing in this café has a keyboard, so the keyboard
  a field raises IS its input method. `type="number"` alone does not settle that: on iOS
  it brings up the numbers-and-punctuation layout, small keys among symbols, rather than
  the big keypad. Eleven fields had no `inputmode`, and every one was money or stock —
  the cash amount, a split, every price on the admin page, the UPI cap, an ingredient
  quantity, and the stock count entered in Kg and L. `decimal` rather than `numeric`,
  because each is read with `parseFloat` and the stock field carries `step="any"`; a
  digits-only pad would take the point out of 0.5 Kg. PINs stay numeric and the two phone
  fields stay `type="tel"`, which raises a phone keypad on both platforms already.
- **the app says things for itself** — there were 86 calls to `alert()`, `confirm()` and
  `prompt()` across five pages, and on an estate of iPads and phones running these as
  standalone apps only the first thing wrong with that is cosmetic. The system sheet
  names the site, so it reads as the browser interrupting rather than the till asking.
  It STOPS THE PAGE: `alert()` is synchronous and blocks the event loop, so every
  Firebase listener, timer and render is frozen until somebody taps OK — a till left
  with an unattended alert has stopped receiving orders, payments and menu changes, and
  a kitchen board goes quietly stale, which is exactly the silent failure `connection.js`
  exists to catch, caused on purpose. Safari and Chrome both offer to suppress repeated
  alerts, so one tap swallows every later warning that session. And it cannot show a
  list, carry the brand, or say which keypad to open — the whole job of a number field
  on a device with no keyboard.
  `dialogs.js` replaces them with four things, and choosing between them is the point:
  `ilaToast` for something transient with nothing to decide, `ilaFieldError` to mark the
  field that is wrong and say why beside it, `ilaTell` for what must be seen and
  acknowledged, `ilaAsk` for what must be decided, and `ilaAskText` where something must
  be typed — the last carrying an `inputmode`, which is the thing `prompt()` could never
  do. The largest group turned out to want LESS interruption rather than a prettier
  version of it: "address required" was a modal covering the very field it was talking
  about. Cancel sits nearest the thumb on every ask, because the thumb is already
  travelling toward where the opening button was. The suite drives the module rather
  than trusting it — both answers and both ways of saying no, focus moved in and handed
  back, `null` on a cancelled text prompt as distinct from an empty string, and that
  none of the three browser dialogs comes back anywhere.
- **the till's less-travelled paths** — replacing 86 browser dialogs meant converting 32
  call sites from something synchronous to something awaited, and making 16 functions
  async to hold them. Three existing suites caught real breakage in the paths they
  already covered; the paths nobody covered were the ones left, and they are the
  expensive ones: voiding a line off a table, merging two bills, marking an unverified
  payment received, a custom tip, and accepting or rejecting a web order. Two failure
  modes are worth naming because neither is visible in a diff. A MISSING `await`:
  `if (!ilaAsk(…))` tests a Promise, a Promise is always truthy, so the guard inverts
  and every confirmation silently auto-confirms — the worst possible outcome for
  prompts that exist to stop somebody voiding a bill by accident. And a MISSING null
  guard, because `ilaAskText` resolves `null` when it is backed out of, exactly as
  `prompt()` returned null, and several call sites `.trim()` the answer. The suite
  drives each real function through the real overlay and watches what it writes:
  answering no must write nothing, backing out of a tip must leave the tip alone, an
  unknown PIN must refuse in words and write nothing, and the web order whose menu has
  not loaded must be released BEFORE the message rather than after — its in-flight flag
  has to clear whether or not anyone is standing there to tap Okay. Dropping one
  `await` from the merge-bills guard makes it fail with `update` in the trail, which is
  two bills merged after the cashier said no.
- **no secure field, still** — the dialogs change shipped `type="password"` on the three
  PIN prompts, which put back precisely what `pin-mask.js` exists to keep out: iOS scans
  a page for a field it considers SECURE and offers to fill it — *"Sign in to ila.cafe
  with your password for …"* — over a working till, mid-service, on a device already
  signed in. A system sheet in the middle of a void, which is the wrong look at the
  wrong moment. `pin-mask.js` already records that changing the type while keeping
  `-webkit-text-security` bought nothing, because WebKit classifies on the masking
  rather than the type, so neither is allowed. The dialog takes `mask: true` instead: a
  plain numeric text box, digits held by `pin-mask.js`, bullets in the box, nothing in
  the document saying password. Held twice — the browser check reads the rendered
  field's type AND its computed text-security and confirms the digits typed are the
  digits that come back, and a source check refuses `type: 'password'` anywhere near
  `ilaAskText`, because that is the obvious thing to write for a PIN and it is the one
  thing that must not be written.
- **the edges Android paints itself** — an iPhone looked seamless and an Android did
  not: the strip behind the home bar came out white. Three separate things chose that
  colour and every one had to be told otherwise. `background_color` in the manifest was
  `#FBF9F6`, an off-white, and it is what the installed app paints around the page
  before the page owns it. Five of the seven pages declared no `theme-color` at all, so
  Android used its own default on the till, both kitchen boards, the stock tablet and
  analytics — every screen except the two that happened to have one. And no page put a
  background on `<html>`: the body's background only propagates to the canvas while the
  root has none of its own, and the canvas is what Android paints the overscroll gutter
  and the home-bar strip from. Analytics was worse again — it had neither
  `viewport-fit=cover` nor bottom insets, so it was the one screen that could never
  draw under the home bar at all. It has the pair now, which the reflow suite already
  insisted on for every other page.
- **the app's own list and calendar** — a `<select>` raises the operating system's
  picker, which on iOS is a grey drum at the bottom of the screen with none of the
  café's colours in it, and a date field raises its calendar. They were the last places
  these pages handed off to something that does not look like the app: eight selects on
  admin, three and two date fields on analytics. What makes the replacement safe is
  that nothing was replaced — the native element stays in the document, hidden, holding
  the value, so every `.value` read and every `onchange=` still talks to it and not one
  of the thirteen call sites changed. A branded button sits in front, opens a branded
  list or month grid, writes the value back and dispatches a real `change`. If the
  script never runs, every one of those controls is still a working native select; the
  screen is less consistent and nothing is broken, which is the right way round.
  Two things had to be learned the hard way here. The observer that catches controls
  built at runtime — the role picker on a staff row, the ingredient rows on a recipe —
  re-syncs every face when the document changes, and rewriting a button's text IS a
  document change, so a paint that always writes feeds itself and pins the main thread;
  it writes only on a real difference now. And `querySelectorAll` returns descendants,
  never the node itself, so an added node that IS a select was skipped — which was both
  of the runtime-built ones. The chevron on the face went in at `opacity: 0.7`, and the
  contrast suite caught it at 3.92:1: hierarchy from size, not from dimming, because
  this brown has no room to dim into. Eleven of the controls also had no accessible
  name at all, which is what the dialog titles itself from — so they have one now, and
  a screen reader has one too.
  What is left is what genuinely cannot or should not change: the notification
  permission prompt is the browser's and fires from a deliberate tap, and the login
  password fields are real passwords where a manager is wanted. The checkboxes and the
  one range slider keep their native controls and take the brand through `accent-color`,
  which buys the look without giving back the keyboard and screen-reader behaviour a
  hand-built one would have had to re-earn.
- **Reduce Motion** — iOS and Android both put it two taps from the home screen, and
  no page asked. The kitchen board pulsed an overdue ticket every 1.2 seconds for as
  long as it was late, which on a bad Sunday is every card on the board in the eye line
  of whoever is cooking. Honoured by shortening the motion rather than deleting it, so
  a zero-length transition still fires and still ends.
- **typing a share into a split line** — reported from the counter: on the split screen,
  click into an item's amount box, type one digit, and the cursor is gone. Every keystroke
  went through `setLineAmount`, which ended in `renderSplit()`, and `renderSplit` rebuilds
  the whole item list by assigning to `innerHTML`. The `<input>` being typed into is one of
  the nodes that assignment replaces, so the first keystroke destroyed the element under
  the cursor and put a fresh one in its place; focus went with it, to `<body>`. A share of
  ₹150 could not be entered at all — you got the 1, and the rest of the keystrokes went
  nowhere. Left there, the till takes ₹1 for what the cashier meant as ₹150, and the line
  it was meant to settle stays owing. The box BELOW the list already knew half of this:
  `setSplitOther` passes `skipOtherField` so `renderSplit` does not rewrite the value under
  the cursor — the same bug, caught once, on the one field where a flag was enough. The
  lines needed the stronger form, because they are not merely rewritten, they are replaced.
  A keystroke now moves the allocation, that line's chips and the footer, and touches
  nothing else; a chip, the stepper and an even split still redraw in full, because none of
  them is somebody typing. Two things are held alongside it. The box may not hold more than
  the line has left, and when a figure is clamped the box has to SAY the figure that will be
  charged rather than a larger one — which is only writable because the element is still
  there. And a chip is lit when the box holds what that chip would put there, so typing that
  amount by hand lights it and editing away from it puts it out: a lit ½ over a box that no
  longer says half is the screen lying about what is being taken. The suite types key by key
  through the page's own handlers, because what broke is `document.activeElement` and a
  source scan can see `renderSplit` split in two without ever finding out whether a second
  keystroke lands.
- **the one control a customer cannot undo** — Empty sat in the same row as Pay, the
  same size, and deleted the whole cart on the first tap. It now takes a second tap
  inside five seconds, and forgets if the dialog is closed — an armed button left armed
  is the same bug with a delay on it.
- **kitchen alarm** — the overdue threshold still adds saturation and oven time
  when the live model does not carry those curves. `etaInterp` reads a missing
  curve as zero, so the alarm would come in short and start calling on-time
  tickets late, silently.
- **the wait estimate agrees with itself** — the same formula exists three times:
  the till quotes from it, the ordering page quotes from it, and the monthly refit
  replays it to decide whether a new model is better than the one it is replacing.
  The suite drives all three over the same carts and requires the same answer, and it
  drives each of them on a DIFFERENT CLOCK. Every timestamp the estimate reads is
  stamped by the server; the devices reading them are a counter iPad, a customer's
  handset and a Worker, and each used to subtract its own `Date.now()`. The old suite
  could not see it, because it handed all of them the same machine's clock — so a
  handset a quarter of an hour fast read the oven as a quarter of an hour colder than
  it was, worth up to twelve minutes on a pizza, silently, because a cold oven is a
  perfectly ordinary thing for the number to say.
- **the refit attributes the wait to the right cause** — the monthly refit rewrites
  the model every page quotes from, and nothing tested it. Its guards were a handful
  of bounds, four of which were declared and read by nothing. It is now driven over a
  synthetic café whose real coefficients this repo knows, and asked not to recover
  them exactly but to blame the right thing: the saturation curve pooled pizzas at
  every oven idle and differenced them against a baseline fitted on hot ones only, so
  an EMPTY station carried the average cost of a cooling oven — and the estimate then
  added the oven curve on top. An empty café with a hot oven quoted 15–20 minutes for
  a pizza whose measured median under exactly those conditions is 5.9.
  The suite also holds the gate that decides whether a refit ships at all. The newest
  fifth of the window is held out of the fit, both models are replayed over it, and a
  candidate that would make the café less accurate is refused. Before this, "the model
  improved" was an assumption — the refit fitted medians and spreads, checked nothing
  looked absurd, and shipped.
- **web orders arrive billed** — a takeaway ordered from a phone reaches the till
  carrying the VPA it is billed to and `billedAt`, the moment the customer was shown
  a code, in the same write that creates it, on the server's clock rather than the
  phone's. An order carrying no `billedAt` was billed by nothing, and the till is
  checked for refusing to tie any credit to it — that guard is what stops an unbilled
  order taking a payment belonging to a bill somebody actually was shown.
  Those two fields are the whole of what makes a web payment verifiable, and if the
  write regresses nothing announces it: orders keep being placed and customers keep
  paying, and every one of them silently stops auto-verifying. The suite drives the
  real ordering page through a real cart and reads what it asked the database to
  store. It also checks the code drawn is a code for that VPA and that total, that a
  malformed routing entry can never end up inside the payment string, and that the
  code goes the moment the money is seen — one still on screen is an invitation to
  pay twice.
  The last thing it asks is what happens when the database says no. `orders/pendingWeb`
  carries a shape — every field named, typed and bounded — and the one field a customer
  can make long is the delivery address, capped at 200 by the rules while the field on
  the page said `maxlength="300"`. An Indian address with a building, a landmark and a
  pincode reaches 300 easily. That write was refused, and nothing noticed: `push()`
  hands back a ThenableReference and its rejection was attached to nothing, so the
  customer was shown a payment code for an order that had never been written, paid it,
  and waited for food the counter had no record of. `orders/track` succeeded alongside
  it, because the label it publishes for a delivery is the word "Order" — so the
  customer's tracking screen worked perfectly for an order that did not exist. The
  field is 200 now, the page trims to 200 as well because a paste clears `maxlength`,
  and everything downstream of that write — the public track record, the code, and
  CLEARING THE CART — waits for it to land. A refusal puts the basket back and says so.
- **the credit a web order already claimed** — the matched credit is claimed before it
  is booked, and web orders claim under a token derived from the order rather than a
  random one. `claimPayment` says why: "If the tab dies between winning the claim and
  writing the booking, the retry recognises its own claim instead of treating the
  credit as taken by someone else and losing the money." It did not. The transaction
  was `curr === null ? token : undefined`, which aborts on any value already there —
  its own included — so the retry the comment describes was refused by its own claim.
  `wvFindMatch` goes on offering that credit to the same order for as long as it is in
  the window, so the order retried on every sweep and was told no every time: the
  customer had paid, the money was in the account, and the order sat "unpaid" on the
  till for good, waiting for somebody to confirm by hand a payment the system had
  already matched. Fixing it opens the more expensive question immediately, and the
  suite holds both halves. `addLedgerEntry` increments `pos/upiTotal`, so booking twice
  adds the payment to the day's takings twice; the only thing stopping a second pass is
  the `o.payment.ref` test at the top of the sweep, and the order does not carry that
  field until the write comes back. Driven with that write held away, the sweep books
  once; without the guard it books over and over, because the claim it re-commits is a
  change to `payments/claims`, and that is one of the things that wakes the sweep.
- **two tills, one cash-up** — and that fix was the next bug. `web-{trackId}` names the
  order and nothing else, so it is the same string on both of the café's tills, and a
  claim a caller may re-commit is a claim *both* may re-commit: each heard the same bank
  credit, each "won", each booked. Every prepaid web order was in the cash-up twice and
  in the day's UPI total twice, for as long as two tills were open. It was not the only
  place. Every guard against doing a thing twice was a variable in one till's memory —
  `_webActing`, `_wvBooking`, `_settlingCash` — and no suite could see past that,
  because each gave its page a database of its own. `two-tills-browser` puts two real
  pages on **one** database (`test/shared-db.js`: writes show locally first, and a
  transaction is re-run against the server's value until it commits or aborts) and asks
  what happens to money both tills hear about:
  - *a web order's payment* — the claim names the order **and the till** now, so one
    till creates it and the other aborts. A claim left by a till that died is still the
    order's: it is taken over after twenty seconds, by compare-and-swap, so one of the
    tills that notice gets it. The marker on the order and the ledger line are one
    multi-path write, so a booking cannot half-land and be retried on top of itself —
    and a booking that arrives after the order was accepted by hand is refused whole,
    by the order's own `.validate` (the emulator suite asks that by name).
  - *accepting or rejecting a web order* — one till **holds** the order while it deals
    with it, and **takes** it off the queue in a transaction on its own node; nothing
    reaches the books unless that commits. Accepted on both tills it was two tickets, a
    dine-in table with every item on it twice, two bills; rejected on both, two rows in
    Refunds Due for one payment. The take also hands back the order as the *server* had
    it, which is the copy whose payment state is believed: an order paid while "Reject?"
    was on screen used to be rejected as unpaid, with the money in the account and no
    refund owed. What has to happen before the take is *an accepted web order reaches
    the kitchen*, below.
  - *cash and UPI at the counter* — the ledger line used to be written before the table
    was asked, "unconditionally". A bill open on both tills and settled on both closed
    once and was booked twice, and the till that lost said nothing. The table's
    transaction is the one place two tills cannot both win, so it decides: the line is
    written by the till whose payment the table accepted, and one it turned away — or
    could not record — is said out loud as NOT RECORDED instead of "recorded, re-open
    the bill", which only ever offered taking the payment again. Two half shares paid
    at two tills at once are still two payments, and both stand.
  - *the wifi blinking with a payment in the air* — the SDK cancels a transaction it
    has sent and not heard back about, with an error that is the same whether the
    server applied it or never saw it (`test:compat` cuts six and gets both). "Recorded"
    was how a payment got taken twice; "not recorded" loses the sale when it did land.
    So every payment is stamped onto the table under its own id (`_pays`), which makes
    making it again safe, and an attempt that errors is simply made again: a table that
    already carries the stamp is left as it is and reported as paid. A payment that
    *closed* the table leaves no table to carry a stamp; whether it was this one that
    closed it is read off the day's bills — the other till's close wrote one, a close
    that was cut off wrote nothing. The cashier is told the till is checking, and not
    to take it again, and then what the answer was.
  - *the payment screens* — a bill settled on the other till takes its UPI code down
    here too; left up, the customer scans it and pays a closed bill. And what a matched
    payment books is fixed at the moment it matches: the tick stays up for 900ms on a
    screen that is in the customer's hand, and a tip tapped in that window used to
    book ₹460 against a ₹450 credit.
  - *tips out, and a cash-out that timed out* — see "cash out of the drawer" below.

  `test:compat` then races two real SDK clients against the emulator over the same
  primitives — including the shared token, where both are told they won — so the
  stand-in database is held to what the real one does.
- **an accepted web order reaches the kitchen** — the take used to come first, before
  the kitchen was told, and that was a way to lose an order. A web order for pizzas was
  accepted and the chef never saw it: the server had taken it off the queue, and the
  connection dropped before the answer was back. The SDK's error for that is the one it
  gives for a request that never arrived, so the till stopped there and said the order
  had not been accepted, over an empty list. No ticket, no bill, nothing in the history,
  and a customer whose phone went on saying "received".
  The order leaves the queue last now. The till puts a hold on it
  (`orders/active/webHold/{id}`, which keeps the other till waiting), sends the tickets,
  waits for the server to say it has them, and only then takes the order and does the
  books — so whatever goes wrong before that, the order is still in the list. A
  transaction cut off in the air is made again, and an order found gone after that was
  taken by this till if the hold is still its own. The hold also carries the number the
  tickets go out under, and the mark that they have gone is in the same write as the
  tickets, so when a phone dies half way another till can finish the order after thirty
  seconds without the kitchen making it twice. On a slow line the card says "Accepting…",
  and after four seconds the till says it is still going, and not to enter the order
  again by hand.
  `web-order-handoff-browser` drops the line, or the phone, at each of those steps and
  then looks at the chef's screen, the books and the queue. `test:compat` asks the real
  SDK about the parts it leans on: two tills reaching for one hold, letting go of it, the
  order being gone from a till's list by the time it is handed the hold, and tickets cut
  off in the air being sent again.
- **which board a line goes to** — by its whole name, the way its price is looked up, and
  only then with the options taken off the end. It used to be cut at the first bracket,
  so a pizza called "Margherita (Veg)" would have gone to the barista's board, priced
  correctly and with nothing said. No item was named that way. One rename in Admin was
  all it needed.
- **closing a day this till cannot see** — End Day archives the ledger the till is
  showing and then deletes `pos/ledgerEntries`. The delete needs any staff role; reading
  the ledger needs the counter's or the owner's. So a sign-in that saw "the cash-up is
  only shown to the counter and the owner" could still close the day, and archived
  exactly what it saw — nothing — before wiping the real thing. It is refused now, as
  is a till whose ledger has not arrived yet, and a second close of a day with nothing
  rung up asks first. On the same screen, a void, a refund and a write-off each read
  `VOID: VOID: …`: the reason already carries its label and the list added another.
- **a credit is spent once** — the ledger reconciler works out which credits are
  already spoken for before it verifies anything, from the live ledger and from the
  rows EOD parks in `pos/unverified`. Two things were wrong with the parked half.
  The `usedRefs` add sat below the `state === 'verified'` skip, so the one kind of
  parked row that definitely owns a credit was the one kind whose ref never got
  recorded — and a verified parked row does not vanish when it verifies: the Worker
  clears it only once the correction is demonstrably in the day's archive, which takes
  two hourly runs. Until then it sits there owning a credit the reconciler reads as
  free, and any live entry of the same amount and bank finds exactly one candidate,
  the counts line up at one and one, and one bank credit settles two different sales.
  The second was the same mistake one level up: `_carryUnverified` starts as `{}` and
  both listeners are opened in the same breath, so on a till whose credits feed
  answered first the whole first pass ran against a carry map nothing had filled in
  yet. An empty map that has not been read is not an empty one — nothing verifies now
  until `pos/unverified` has answered, and a refusal counts as an answer, because a
  gate that never opens is the same bug wearing the other hat.
- **web-order payments** — the till knows which bank credits are already spoken
  for. `payments/claims` is keyed by the bank's own reference, which is not a
  clock, so a `limitToLast` on it is a limit on keys: after a few hundred credits
  the visible set stops containing today's, a claimed credit reads as free, and a
  pending web order is shown "✓ paid" against money the counter has already taken.
  The claim state is watched per credit in the window instead, and the suite drives
  the real feed against a stub that sorts the way Firebase does.
- **kitchen DONE** — one tap on a ticket is one ticket, however many times the
  button is pressed. The card only fades once the read behind it comes back, so on
  a slow connection it is still tappable — and a second tap used to ring the
  counter again and count the station done twice. On a split order that second
  count tells the customer their food is ready while the bar has not started the
  drinks. Both kitchen pages carry the same code, so both are checked.
- **refunds and voids** — the two ways money goes back out are each one atomic
  write. Flagging the record, reversing the till and writing the compensating
  ledger line used to be three awaits in a row, so any one of them could be the
  last to land: a refund recorded but never taken off the UPI total, or taken off
  and still listed as owed, or a bill reading VOIDED with the till untouched and no
  button left to finish it. Each said "Nothing was changed — try again", and doing
  as it asked made the second copy.
- **a voided bill is out of everywhere it was** — a void flagged the bill, took its total
  off the till, and stopped. No figure in Analytics asked about the flag, and nor did the
  day totals that "All time" is added up from. The UPI account it was paid into kept the
  money in its month, so it met its cap early and the next customer was sent elsewhere.
  The payment stayed among those waiting for the bank, was chased by a notification, and
  could take the credit of a bill that stood. History, the cups, the closing's bill count
  and the GST invoice carried on as if nothing had happened. And what did come off the
  till came off one side of it: ₹240 by UPI and ₹180 in cash went back as ₹420 of whichever
  was paid last, because that was the only method on the record.
  Each payment goes on the bill as it was booked now (`payment.pays`: how much, which way,
  which account, when), and the void takes back exactly those, out of everything, in the
  same one write. The places are listed above `voidBill` in `admin.html`, and a new one
  that counts bills belongs on that list. A bill from before payments were kept is asked
  about if it was paid in more than one way, rather than guessed. One that was voided
  before any of this has a **Finish** button, which does the rest and leaves the till alone.
  A website order the café declines is kept beside the bills, marked, and Analytics counted
  that too: an order, its items, and the customer's money if they had paid, which is owed
  back to them. What is a sale is one question now, `isSale` in `analytics.html`, and every
  loop over orders there asks it.
  `void-bill-browser` puts the till, the owner's screen and Analytics on one database, voids
  a bill of every kind, and looks for it in all of them. The rules suite runs the page's own
  void in the emulator: a database refuses an update whole, so one path the owner may not
  write is a café that cannot void.
- **unpaid web orders** — a prepaid order that is not paid reaches someone. There
  are two ways one sits unpaid — nothing ever billed it, or it was billed and
  nothing came back — and the POS had an alert for each. Only the first fired: the
  second waited on `orders/track/{id}/needsManualVerify`, which nothing in this repo
  has ever written, while the first skipped every order that *had* been billed on
  the grounds that the second covered it. A customer who was asked and never paid
  produced no alert at all, for as long as the order existed.
- **rules, in the emulator** — `database.rules.json` is loaded into a real database
  and asked what each *role* may read and write. The offline suite can only read the
  file, and `tools/probe-rules.js` asks the live database with no credentials, so it
  can only ever ask what a stranger can read, after a deploy. This asks the question
  the other two cannot, on every pull request. Half of it is derived from the access
  map — every path an app uses must be permitted to the app that uses it, which is
  what makes tightening a rule safe: a locked-out till fails here rather than at the
  counter. The Worker gets the same treatment from `worker.js`, and needs it more:
  its reads fail silently, so a rule that shuts the robot out stops the hourly report
  and the monthly refit without breaking anything anyone can see. The other half is written by hand, because a list derived from the rules
  would agree with them by construction and check nothing. It also walks everything
  `admin.html` and `analytics.html` show and fails if any other role can reach it —
  those two pages check the role in a browser the holder controls, which is advice
  until the rules say the same thing.
- **the deploy probe's own footing** — `tools/probe-rules.js` reads a refusal as a
  pass, twenty-odd times, and that is sound only while the refusals are Firebase's.
  Every way of not reaching Firebase produces refusals too — a proxy that denies the
  host, a network policy, an outage — so run without a route to the database, every
  forbidden path is "denied" and the report is a clean bill of health for a database
  the process never spoke to. Found by running it inside a sandbox whose egress proxy
  answers 403 to CONNECT: all six public paths failed loudly, and all twenty-two
  forbidden ones passed. The public paths are now a positive control — one of them
  must answer before any refusal below counts — and this suite drives the real script
  against a stub answering the way each of those worlds answers: unreachable, healthy,
  reachable-and-leaking, and one-public-path-down, which is a finding about the rules
  and must not be mistaken for the network.
- **the SDK the till runs on** — every other browser suite stubs `window.firebase`,
  because what those suites ask about is the page's own code. That left the Firebase
  SDK itself with no coverage, on pages pinned to a 2021 release that had to move
  eventually. `npm run test:compat` reads the version and the integrity hashes out of
  the pages, fetches those exact bundles, refuses to run unless their bytes hash to
  what the pages committed — and then drives a real browser through the operations
  the money paths are built from: `ServerValue.increment`, a multi-path update at the
  root, a transaction that aborts, a listener that is detached. Moving the SDK is the
  moment you find out whether any of those changed.
- **cash out of the drawer** — `expense`, `withdrawal` and `tip_payout` are written
  by the Worker and by nothing else. Each sat behind a PIN prompt in the till, and
  the prompt was advice: `pos` is writable by any staff role, so the entry could be
  pushed with a colleague's name on it and no PIN at all. The Worker verifies a staff
  token *and* the PIN, then writes the ledger line and the drawer decrement in one
  atomic write; the rules refuse those three types from every browser, which is the
  half that makes the prompt a gate. Everything else in the ledger is still the
  till's to write — a sale has to be recordable when the Worker is unreachable — and
  each of those now moves its line and its running total in one write, and says so on
  screen if that write is refused rather than swallowing it. **And the same request,
  sent twice, is recorded once.** The till gives up on the Worker after fifteen seconds
  and cannot know whether it was heard; its only move is to send again, and an entry
  keyed off the Worker's clock made that a second withdrawal every time. The till now
  names each cash-out (`requestId`: the same on every retry of one confirmed entry, new
  for the next) and the Worker writes the entry under that name and answers a name it
  has already recorded with the entry that is there. A tip payout's name is the same on
  *both* tills — "the payout that takes this day's pool from ₹X paid to ₹X+due" — and
  the pool is moved *to* that figure rather than *by* the amount, so the tips paid out
  on two tills at once are one TIPS OUT line, one movement of the drawer, and a pool
  that reads as paid once.
- **stock on and off the shelf** — `inventory/stock` and `inventory/logs` are written
  by the Worker and by nothing else, so a prep or a delivery cannot be recorded without
  a PIN and cannot happen without a log line. The prompt used to be advice twice over:
  it ran in a browser, and `inventory` was writable by any staff role, so the write did
  not need it. The Worker reads the recipe rather than being told it, and the stock
  tablet no longer downloads the staff PIN hashes at all.
- **the table index prune** — the one job here that deletes. It takes entries older
  than its window and nothing else: an entry a minute inside it is one a customer may
  still be using, an entry whose timestamp it cannot read is left alone rather than
  guessed at, and a read it could not make deletes nothing — a denied read must not
  look like an empty index.
- **one order, not the whole history** — a customer can read their own order by its
  id and find it from the table they are sitting at, and cannot list every order the
  café has taken. Nor take every trackId at once from the index that replaced the
  query, which would be the same leak one level up.
- **cash-up** — the day's archive lands before the till is cleared, and the till is
  cleared before the report is handed off to WhatsApp. That hand-off is a real
  navigation, and it takes the socket — and any un-acked write still on it — with
  it. The reset is one atomic update rather than four writes, because a till that
  comes back half-reset carries yesterday's UPI total into today's takings. A write
  that never answers ends the cash-up with a message rather than a frozen screen.
- **nothing the Worker reads whole grows** — the whole-node sweep looked at seven
  pages and not at the one component that is not a page, which is the worst place for
  this to go unlooked at. A browser reading a node whole is one device, once, with a
  person watching it; the Worker does it on a schedule, with nobody watching, inside a
  runtime with a hard ceiling on memory and time — and every one of its reads fails
  silently, which is why the rules suite checks the robot's access separately in the
  first place. Adding it found two. The weekly digest read `pos/eodArchive` whole —
  every trading day the café has ever had, each carrying that day's entire bills and
  ledger — to pick seven days out of it, thirty lines below the function that goes out
  of its way to read the same node shallow for exactly this reason. And the monthly ETA
  refit read `orders/completed` whole, the largest node here and the one nothing ever
  removes from, to derive a 75-day window. Neither gets slower in a way anyone can see;
  they stop, and a report that stops arriving looks like a quiet week. Both take the
  recent end by key now, which needs no index, and the refit reports a window its cap
  cut short rather than absorbing it — a sample silently smaller than the window is the
  one thing the volume gates cannot tell from a quiet quarter.
- **a bank credit that never landed** — the email route has no caller. An alert
  arrives, the Worker runs, and whatever it does or fails to do is the end of it:
  there is no response for anyone to read and no screen it appears on. So a refused
  write to `payments/incoming` was a payment that ceased to exist — the customer had
  paid, the till never saw a credit, the order never auto-verified, and the only trace
  was a console line in a runtime nobody watches. It is indistinguishable from a bank
  that stopped mailing. It goes through `reportIfItThrows` now, the same machinery the
  scheduled jobs use: recorded under `ops/cronFailure`, which the Worker-health panel
  on `analytics.html` renders by name, pushed to the owner at most once in the throttle
  window, and — the half that matters as much — cleared when a write succeeds, so a
  bank that recovers stops looking broken. The write also retries once on a rejected
  token, and only on that: the robot's token is cached for the life of a warm isolate,
  so without dropping it the first 401 poisons every write that isolate makes
  afterwards, while retrying a write the database has judged invalid just does it twice.
- **the request that never answers** — two screens hand work to the Worker rather than
  writing it themselves: the till, for cash leaving the drawer, and the stock tablet,
  for a delivery or a prep. Both were written as though a `fetch` either succeeds or
  rejects. It does neither when the connection is MADE and then goes nowhere, which is
  the shape of nearly every café outage and the exact case `connection.js` exists for:
  the tablet is on the wifi, the router answers, the uplink is dead. A browser applies
  no timeout of its own to that, so the await never settles — and both pages disable
  the button before the call and re-enable it after, the stock tablet in a `finally`
  that is therefore never reached. The control stays dead and the screen says
  "Recording…" until somebody reloads a device they are in the middle of taking money
  on. Fifteen seconds now, and the message says what is and is not known: the Worker
  may have received it, so the answer is to CHECK the cash-up rather than to enter the
  withdrawal again. The suite drives both real pages against a request that connects
  and then says nothing, and asks the only question that matters — does the button come
  back — because a timeout is visible in the source without saying anything about that.
- **the fault that went nowhere** — the Worker is the component nobody watches, so it
  is the one that is watched: `ops/cronFailure` for a throw, `ops/pushHealth` for
  whether a notification landed, `ops/cronHeartbeat` for whether a scheduled job ran at
  all, and a workflow reading the last of those from outside. The tills had none of it,
  and they are where the money is: 113 `catch (e) {}` and a score of `console.error`
  across the seven pages, on devices with no console open, in a café. Every fault found
  in this project so far was found by somebody noticing something odd at the counter,
  or by reading the source afterwards. The sharpest case is the one that cost money —
  the ordering page wrote an order, the database refused it for being one field too
  long, and the rejection was attached to nothing. That is an `unhandledrejection`: the
  browser knew, and nothing was listening. `connection.js` listens now, and writes
  `ops/clientErrors`, which the Worker-health panel renders beside the Worker's own.
  It is not a log and must not become one: the key is a signature — page, message,
  where it came from — so the hundredth occurrence of one fault overwrites the first
  and bumps a count, and the node's length is the number of DISTINCT things going
  wrong. A message can still carry variable text, so the Worker prunes anything not
  seen for a fortnight, on the same argument as the table index: these are diagnostics
  rather than records, and a fault still happening rewrites its row and comes straight
  back. Two caps hold a page that is coming apart from also filling the node it reports
  into — eight faults per load, and the same signature at most once a minute — and the
  reporter refuses to report itself, because an error reporter that can raise an error
  is a loop. **The customer page reports through the Worker**, because it cannot write
  the node and must not be able to: an anonymous session is every stranger, and the
  rules refuse one — which left the gap sitting on the only screen a customer touches,
  where the fault that cost money happened, and the one screen with nobody standing over
  the device. So the ordering page posts the fault and the Worker writes the row as the
  robot, having trusted none of it: the key is computed from the text rather than sent,
  so a caller cannot pick a row to overwrite; the page is not the caller's to claim, so
  a report cannot pretend to come from the till; every string is cut to the length the
  rules validate; and a report that would ADD a row is refused once the node is already
  long, while a row that exists goes on counting — the browser's eight-a-load is an
  honest page's limit and nobody else's. The rule itself did not move, which is the
  thing to check first if this is ever revisited.
- **every page carries every shared mechanism** — the offline bar, the update banner,
  the shell cache and the app's own dialogs are cross-cutting by design, and each was
  wired into the pages one at a time, by hand. A page gets missed, and nothing says so,
  because a page missing one of these is not broken — it is slower, or quieter, or a
  little further behind. Three mechanisms covered three different subsets of the seven:
  `inventory.html` loaded no `build-check.js`, so the stock tablet was never offered a
  new build and could sit weeks behind with nothing on screen to say so and nothing to
  tap; and `analytics.html` and `inventory.html` registered no service worker at all,
  so neither had a shell cache and every open fetched the page whole — 177KB, in
  analytics' case. **That last one was reported from the floor**, not found by reading:
  reopening the app straight after closing it was fast, and reopening it later was much
  slower. That is exactly what a page with no shell cache does. GitHub Pages sends a
  ten-minute HTTP cache (which is why `sw.js` revalidates with `no-cache`), so inside
  ten minutes the browser's own cache answered and the open was instant; after ten
  minutes there was nothing between the page and the network. The pages the service
  worker holds are served from Cache Storage either way, which is why the till and the
  ordering page never showed it. `admin.html` was a fourth case and the most fragile:
  it registered the worker only inside `notifInit()`, which returns early on any device
  that cannot take web push, so whether admin opened quickly depended on whether the
  browser did notifications. The suite holds all seven pages to each mechanism, and to
  the one that is correctly NOT universal — `dialogs.js` is required of a page that
  calls a dialog and of no other, because the kitchen boards ask nothing of anybody and
  a blanket rule there would have been a wrong rule that looked like coverage.
- **write-only paths** — across the pages and the Worker, every database path
  something writes is read back somewhere, and every path something reads is
  written by something. A screen that will always be empty is harder to spot than
  a record nobody can see, because an empty list looks like a quiet day.
  Two features had been recording faithfully for as long as they existed and were
  readable from nowhere: the prep and delivery log, and the record of bills written
  off unpaid. The write worked in both; nobody had closed the loop.

CI runs these on every pull request and on `main`.

## Database rules

The rules are the only real security boundary: every check inside a page is
advice to a cooperating browser. They live in
[`database.rules.json`](database.rules.json) and `npm test` checks them — see
[`docs/database-access.md`](docs/database-access.md) for what it can and cannot
verify.

Rules cascade downwards and cannot be revoked lower down: a `.read` on a parent
grants read to everything beneath it, whatever the children say. So the public
read sits on the exact nodes a customer needs and nowhere above them. The same cascade
is why `pos` no longer carries a blanket `.read`: it handed the ledger, the bills,
the drawer and the cash-up archive to every signed-in role, including the bar and
the kitchen, which read none of them. `npm test`
holds that list — `menu`, `settings`, `eta/model`, `eta/live`, a single
`orders/track/{trackId}`, one table's `orders/tableIndex`, and a single GST invoice's
`gst/public/{token}` — and fails on anything added to it or removed from it.

`orders/track` was on that list as a whole node until recently, because a customer
scanning a table QR queried it by `table` and a query needs read on what it queries.
One unauthenticated request returned every order the café had ever taken. The lookup
moved to `orders/tableIndex`, which holds trackIds and timestamps and nothing else,
is readable one table at a time, and is pruned to six hours by the Worker.

The two nodes an anonymous visitor can *write* — `orders/pendingWeb` and
`orders/track` — carry a shape: every field named and typed, strings bounded, cart
lines that must be cart lines, and a `createdAt` that has to be the server's own
clock. Checked on creation, which is the whole of what a stranger can do to either
of them, so nothing already recorded has to satisfy a rule it predates.

## The Worker

[`worker/`](worker/) holds the Cloudflare Worker that sends push notifications,
ingests bank credit alerts, and refits the ETA model each month. It is the only
component that runs somewhere a customer's browser cannot reach, and the only
holder of the credential allowed to write `eta/model` and `payments/incoming`.

The refit now measures itself. It holds the newest fifth of its window out of the
fit, replays both the candidate model and the one in use over those orders, and
refuses a candidate that would quote them worse — on-time share, and how far the
middle of the quote sat from the truth. That replay is a third copy of the estimate
formula, which this codebase has been bitten by twice before, so it is pinned by
`eta-agreement`: the till, the ordering page and the Worker are driven over the same
carts and have to agree. What the refit measured is written to `eta/recalMeta` and
shown on the model card in analytics, because a refit that made things worse and a
refit that made things better used to look identical from outside.

It does **not** deploy with the pages — see [`worker/README.md`](worker/README.md).

## Deploying

Push to `main`. GitHub Pages serves the result. The Worker is separate, and so
are the database rules; neither ships with a push.

Two things to know:

- `sw.js` serves the cached shell and applies a new build on the **next** open.
  A tablet open all day has no next open, and neither does a kitchen screen. So
  every page staff leave open loads [`build-check.js`](build-check.js), which polls
  `build.json` and offers a **Reload now** banner when the page is behind. It never
  reloads by itself — a till reloading mid-transaction, or a kitchen screen blanking
  while someone reads a ticket, is a worse bug than a stale one.

  Each page declares its own build on the tag that loads it:

  ```html
  <script src="/build-check.js" data-build="2026-08-26.2"></script>
  ```

  `build.json` must be bumped with the pages, and `npm test` fails if any page
  drifts from it. Move all of them together:

  ```sh
  npm run bump              # next build for today
  npm run bump 2026-09-01.1 # or say which
  ```
- Database rules do **not** deploy with a push. Run the **deploy database rules**
  workflow from the Actions tab and type `DEPLOY`. It runs the rules suite first,
  deploys, then reads the live rules back and diffs them against the file — a run
  that says it worked has checked that it did.

  If a check after the deploy fails, it restores the rules that were live before
  and re-checks those — a bad rules file is never left in force while someone
  reads a failed workflow. It refuses to deploy at all if it cannot take that
  copy first.

  Deliberately not automatic: rules are the only real security boundary, and a bad
  commit deploying itself could lock the till out of the database or open it with
  nobody in the loop. Locally, `firebase deploy --only database` still works.
