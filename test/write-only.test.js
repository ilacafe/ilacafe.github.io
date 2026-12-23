// Which paths does something write that nothing reads?
//
// Asked once by hand, this question found two features that had been recording
// faithfully for as long as they had existed and were readable from nowhere:
//
//   inventory/logs   every prep batch and delivery — who, what, how much, and
//                    what came off the shelf to make it
//   security/unpaid  every bill written off at cash-up — the table, the items
//                    on it, what had been paid, and who authorised the rest
//
// Both were found the same way and neither was a subtle bug. The write worked;
// nobody had closed the loop. This asks the question on every run, so the next
// one is caught when it is written rather than years later.
//
// A path counts as read if any app reads it, an ancestor of it, or a descendant
// of it. Writing orders/active/chef/$id and reading orders/active/chef is one
// feature, not an orphan.

const fs = require('fs');
const path = require('path');
const { ROOT, derivePaths, deriveWorkerPaths, unresolvedWrites, suite } = require('./helpers');

const { check, note, done } = suite('Write-only paths — recorded and unreadable');

// Written on purpose with nothing reading it back. Adding to it should take an
// argument: a record nobody can see is usually a feature half-built, not a decision.
// Each entry needs a reason.
const DELIBERATELY_WRITE_ONLY = {
  'orders/active/webHold/$key': 'a lock, not a record: which till is dealing with a web order. It is ' +
                                'read by the transaction that takes it, which the map counts as a write',
  'orders/active/webHold/$key/sent': 'the part of that lock that says the kitchen has the tickets',
};

const used = derivePaths();
const worker = deriveWorkerPaths();

// One view of the whole system: the pages and the Worker together. A path the
// Worker writes and a page reads is a working feature, and so is the reverse —
// splitting them would report both halves as orphans.
const all = new Map();
for (const [p, v] of used) all.set(p, { read: v.read.size > 0, write: v.write.size > 0, who: [...v.write] });
for (const [p, v] of worker) {
  const rec = all.get(p) || { read: false, write: false, who: [] };
  if (v.read) rec.read = true;
  if (v.write) { rec.write = true; rec.who = rec.who.concat('the Worker'); }
  all.set(p, rec);
}
// The pages a customer opens from a link — pay.html from a pay link, invoice.html from
// a GST invoice link — read over REST without signing in, so they are not among the
// apps the map is derived from. What they read is derived from their own source here
// rather than listed, so a page that stops reading a path stops counting for it.
const LINK_PAGES = ['pay.html', 'invoice.html'];
const linkReads = [];
for (const page of LINK_PAGES) {
  const src = fs.readFileSync(path.join(ROOT, page), 'utf8');
  for (const m of src.matchAll(/fetch\(\s*DB\s*\+\s*'\/([^']+)'(\s*\+)?/g)) {
    let p = m[1];
    if (p.includes('.json')) p = p.slice(0, p.indexOf('.json'));
    else if (m[2]) p = p.replace(/\/+$/, '') + '/$key';
    p = p.replace(/^\/+|\/+$/g, '');
    if (!p) continue;
    linkReads.push(page + ' reads ' + p);
    const rec = all.get(p) || { read: false, write: false, who: [] };
    rec.read = true;
    all.set(p, rec);
  }
}
const paths = [...all.keys()];

// $key stands for a segment the deriver could not resolve — an id, or a variable
// like KDS_STATION. It matches any single segment, so writing
// orders/active/$key is covered by reading orders/active/chef.
function related(a, b) {
  const x = a.split('/'), y = b.split('/');
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] === '$key' || y[i] === '$key') continue;
    if (x[i] !== y[i]) return false;
  }
  return true;   // one is the other, or an ancestor of it
}

// Before asking anything of the map, check the map is a map.
//
// A derived path is a database path: segments of ordinary key characters, with $key
// standing for one the deriver could not resolve. When the parser mistook
// `'orders/history/' + key + '/voided'` for a single literal, it produced rows named
// after their own source text — and every question below was still answerable about
// them, so nothing failed. A path that is not a path is worse than a missing one: it
// reports a rule as present at somewhere that does not exist.
{
  const wellFormed = /^[A-Za-z0-9_$.-]+(\/[A-Za-z0-9_$.-]+)*$/;
  const malformed = paths.filter(p => !wellFormed.test(p));
  check('every path the map derived is a path',
        malformed.length === 0,
        malformed.slice(0, 3).map(p => JSON.stringify(p)).join(', '));
}

const readable = paths.filter(p => all.get(p).read);
const written = paths.filter(p => all.get(p).write);

const orphans = [];
for (const p of paths) {
  const rec = all.get(p);
  if (!rec.write) continue;
  if (p in DELIBERATELY_WRITE_ONLY) continue;
  if (readable.some(r => related(p, r))) continue;
  orphans.push(p + ' (written by ' + rec.who.sort().join(', ') + ')');
}

check('every path an app writes is read back somewhere',
      orphans.length === 0,
      orphans.join('; '));
orphans.forEach(o => note('nothing can see: ' + o));

check('the pages opened from a link are read for what they read', linkReads.length >= 2, linkReads.join('; '));
note(linkReads.join('; '));
note(paths.length + ' paths across the pages and the Worker, ' +
     readable.length + ' read by something, ' + written.length + ' written by something');

// ---------------------------------------------------------------- and the reverse
// A path something reads and nothing writes is a screen that will always be
// empty. Harder to notice than a write-only path, because an empty list looks
// like a quiet day.
{
  const NOTHING_WRITES_THESE = {
    // Written by a person, in the Firebase console or by hand.
    'staff': 'PIN hashes, set up by the owner rather than by any page',
    'gst/mailSetup': 'written by .github/workflows/gst-mail-setup.yml (tools/gst-mail-setup.js) with ' +
                     'the service account: how far the CA\u2019s address has got with Email Routing',
  };

  const unfed = [];
  for (const p of paths) {
    const rec = all.get(p);
    if (!rec.read) continue;
    if (p in NOTHING_WRITES_THESE) continue;
    if (written.some(w => related(p, w))) continue;
    unfed.push(p);
  }
  check('every path something reads is written by something', unfed.length === 0,
        unfed.join(', '));
  unfed.forEach(u => note('always empty: ' + u));
  note('an empty list looks like a quiet day, which is why this one hides well');

  // What this pair cannot see: a node the Worker both writes and reads, and
  // nothing else touches. ops/cronFailure is one — the throttle reads back what
  // it wrote — so it counts as read here even while no person can see it. That
  // is a real category and it is left alone deliberately: a job keeping its own
  // state is legitimate, and flagging every instance would bury the ones that
  // matter. eta/recalMeta was in that position until analytics started reading
  // it, and it took a person asking to notice.
  note('a node the Worker writes and only the Worker reads still counts as read');
}

// The check above passes trivially if derivePaths ever returns nothing, which is
// exactly how a green tick comes to mean nothing. It has happened twice in this
// repo already — a grep that matched no lines, and a source slice that came out
// empty.
check('and the map it is derived from is not empty',
      paths.length > 40 && readable.length > 20,
      paths.length + ' paths / ' + readable.length + ' read');

// The wildcard rule is load-bearing: without it orders/active/$key reads as an
// orphan and the suite cries wolf until someone deletes the check.
check('a $key segment matches a named one',
      related('orders/active/$key', 'orders/active/chef') &&
      related('pos/bills/$key', 'pos/bills'));
check('but unrelated paths stay unrelated',
      !related('security/unpaid', 'security/voids') &&
      !related('pos/bills', 'orders/history'));

// ---------------------------------------------------------------- the map can see the writes
// A write the deriver cannot see is a path this file cannot judge, and — more to
// the point — a rule nobody reviews, since the access map is what the rules are
// checked against. Multi-path updates were entirely invisible to it: the path
// lives in the object key, not in ref().
{
  const used2 = derivePaths();
  const viaUpdate = [...used2.entries()]
    .filter(([, v]) => v.writes.some(w => w.snippet === 'multi-path update'))
    .map(([p]) => p).sort();

  check('multi-path update writes are in the map',
        viaUpdate.length >= 4,
        'found: ' + (viaUpdate.join(', ') || 'none'));
  viaUpdate.forEach(p => note('placed from an update key: ' + p));

  // Keys are relative to whatever ref .update() was called on. Filing a write
  // under the wrong path is worse than not seeing it, so the one case in the
  // repo where the base is not the root is pinned by name.
  check('and a key under a non-root ref is placed beneath it',
        viaUpdate.includes('pos/unverified/$key'),
        "db.ref('pos/unverified').update(carry) — carry's keys are children of it, not full paths");

  // What is left cannot be placed from the source: the prefix is in a variable.
  // Pinned so a new unplaceable write forces a decision rather than joining a
  // list nobody looks at.
  const unresolved = unresolvedWrites();
  check('and what it still cannot place is the set we know about',
        unresolved.length === 3 && unresolved.every(u => /^base \+/.test(u.expr)),
        unresolved.map(u => u.file + ': ' + u.expr).join('; ') || 'none');
  note('those three write state/ref/lateVerified under a ledger or unverified entry,');
  note('and both parents are in the map above — the exact child is not');
}

done();
