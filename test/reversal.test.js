// Money going back out: a refund marked paid, and a settled bill voided.
//
// Both reverse real money, and both were three awaits in a row — flag the record,
// reverse the till, write the compensating ledger line — with nothing tying them
// together. Any one of them could be the last to land:
//
//   refund stopped after the ledger line   the till still counts money that has
//                                          already left the bank
//   refund stopped after the reversal      the refund is still listed as owed, so
//                                          it gets paid and recorded a second time
//   void stopped after the flag            the bill reads VOIDED with the till never
//                                          reversed, and the button that would
//                                          finish it is gone
//
// In every one of those the page said "Nothing was changed — try again", which was
// not true, and doing as it asked made the second copy.
//
// A multi-path update is atomic. These check each reversal is exactly one write,
// that the write carries all of its parts, and that a second press cannot make a
// second copy of it.
//
// A void has a dozen parts now: a bill is taken out of everywhere it was counted, not
// only the till. That the three real screens agree afterwards is asked in a browser, in
// void-bill-browser.test.js. What is asked here is that it is still one write when all of
// them apply, and what it does about a bill that does not say how it was paid.

const { readPage, extractFunction, extractAssignedFunction, buildModule, suite } = require('./helpers');

const { check, note, done } = suite('Refunds and voids — one write, once');

const src = readPage('admin.html');
const clone = v => (v === null || v === undefined) ? v : JSON.parse(JSON.stringify(v));
const INCREMENT = (n) => ({ '.sv': { increment: n } });
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

// Every write the page makes, in order, with the paths one update touched kept
// together — which is the whole question here.
// refuse: the paths it will not let be read. down: it takes no writes at all.
function harness(seed, refuse, down) {
  const state = Object.assign({}, seed);
  const writes = [];
  let keys = 0;
  const ref = (path) => ({
    update(v) {
      if (down) return Promise.reject(new Error('permission_denied'));
      writes.push({ at: path, value: clone(v) });
      Object.keys(v || {}).forEach(k => { state[path ? path + '/' + k : k] = clone(v[k]); });
      return Promise.resolve();
    },
    set(v) { writes.push({ at: path, value: clone(v), whole: true }); state[path] = clone(v); return Promise.resolve(); },
    push(v) {
      if (v === undefined) return { key: '-Nkey' + (++keys) };
      writes.push({ at: path, value: clone(v), whole: true });
      return { key: '-Nkey' + (++keys) };
    },
    once() {
      if (refuse && refuse.test(path)) return Promise.reject(new Error('permission_denied at /' + path));
      return Promise.resolve({ val: () => (state[path] === undefined ? null : clone(state[path])) });
    }
  });
  return { writes, state, db: { ref: (p) => ref(p === undefined ? '' : String(p)) } };
}

function speech() {
  const said = { alerts: [], asked: [] };
  return {
    said,
    globals: {
      firebase: { database: { ServerValue: { TIMESTAMP: 1756200000000, increment: INCREMENT } } },
      // These used to be alert/confirm/prompt. They are the app's own dialogs now,
      // because a browser dialog blocks the event loop and a till holding one has
      // stopped listening to the database. The shapes are what the page awaits:
      // ilaAsk resolves a boolean, ilaAskText a string or null when backed out.
      ilaAsk: (t, d) => { said.asked.push(String(t) + ' ' + String(d || '')); return Promise.resolve(true); },
      ilaAskText: () => Promise.resolve('wrong amount charged'),
      ilaTell: (t, d) => { said.alerts.push(String(t) + ' ' + String(d || '')); return Promise.resolve(); },
      ilaToast: (m) => { said.alerts.push(String(m)); },
      Date, Math, JSON, Object, parseFloat, parseInt, String, console,
    }
  };
}
const trail = (h) => h.writes.map(w => w.at + ' [' + Object.keys(w.value || {}).join(', ') + ']').join(' | ') || '(nothing written)';

(async () => {
  // ---------------------------------------------------------------- refunds
  {
    const source = extractAssignedFunction(src, 'refundDone');
    const DUE = (extra) => Object.assign(
      { amount: 640, tableOrAddress: 'Web order', phone: '9990001111', payId: 'web_tk9' }, extra);

    const till = (row) => {
      const h = harness();
      const s = speech();
      const api = buildModule([source], Object.assign(
        { db: h.db, refundsCache: { r1: DUE(row) }, window: { currentAdmin: { name: 'Ravi' }, _refunding: {} } },
        s.globals), ['refundDone']);
      return { h, said: s.said, api };
    };

    const t = till();
    t.api.refundDone('r1'); await settle();

    check('a refund is one write, not three', t.h.writes.length === 1, trail(t.h));
    const w = t.h.writes[0] || { at: '?', value: {} };
    check('and it is at the root, so that one write spans all three nodes', w.at === '', w.at);
    check('it writes the compensating ledger line',
          Object.keys(w.value).some(p => p.indexOf('pos/ledgerEntries/') === 0), trail(t.h));
    check('it reverses the day’s UPI total by the refund',
          JSON.stringify(w.value['pos/upiTotal']) === JSON.stringify(INCREMENT(-640)),
          JSON.stringify(w.value['pos/upiTotal']));
    check('and it marks the refund done in the same write',
          w.value['orders/refundsDue/r1/status'] === 'refunded' &&
          w.value['orders/refundsDue/r1/refundedBy'] === 'Ravi', trail(t.h));
    note('so the row cannot leave the list without the money being recorded, or the reverse');

    t.api.refundDone('r1'); await settle();
    check('a second press records nothing further', t.h.writes.length === 1, trail(t.h));
    note('the row stays tappable for a round trip after the confirm');

    const already = till({ status: 'refunded' });
    already.api.refundDone('r1'); await settle();
    check('a refund already recorded is refused, and says so',
          already.h.writes.length === 0 && already.said.alerts.some(a => /already recorded/i.test(a)),
          trail(already.h) + ' · said: ' + (already.said.alerts.join(' / ') || '(nothing)'));
  }

  // ------------------------------------------------------------------ voids
  {
    const source = ['upiKey', 'uvClassify', 'paidBy', 'billWorth', 'localDay', 'voidPays', 'takeBillOut'].map(n => extractFunction(src, n))
      .concat(extractAssignedFunction(src, 'voidBill'));
    const BILL = (method) => ({ payment: { total: 1250, method: method, verified: true }, tableOrAddress: 'Table 2' });

    // opts: bill and key (instead of a plain one), seed (the database), refuse (paths that
    // may not be read), down (nothing may be written), carry (pos/unverified), review
    // (upiReview), answers (what is typed, one per question), push (what sending the
    // notification does).
    const till = (method, alreadyVoided, opts) => {
      opts = opts || {};
      const h = harness(Object.assign(alreadyVoided ? { 'orders/history/b1/voided': true } : {}, opts.seed), opts.refuse, opts.down);
      const s = speech();
      const answers = (opts.answers || []).slice();
      const api = buildModule(source, Object.assign({
        db: h.db, voidBillsCache: { [opts.key || 'b1']: opts.bill || BILL(method) },
        window: { currentAdmin: { name: 'Ravi' }, _voiding: {} },
        uvLedger: {}, uvReview: opts.review || {}, uvCarry: opts.carry || {}, upiCfg: {}, gstRegMonth: null, gstLoadRegister: () => {},
        loadVoidBills: () => {}, ilaPushBody: opts.push || (() => Promise.resolve(null)),
        ALERT_WORKER_URL: '', fetch: () => Promise.resolve({}),
      }, s.globals, answers.length ? { ilaAskText: () => Promise.resolve(answers.shift()) } : {}), ['voidBill', 'voidPays']);
      return { h, said: s.said, api };
    };

    const upi = till('UPI');
    upi.api.voidBill('b1'); await settle();
    check('a void is one write, not three', upi.h.writes.length === 1, trail(upi.h));
    const v = upi.h.writes[0] || { at: '?', value: {} };
    check('it flags the archived bill, which is kept either way',
          v.value['orders/history/b1/voided'] === true &&
          v.value['orders/history/b1/voidBy'] === 'Ravi', trail(upi.h));
    check('it reverses the till',
          JSON.stringify(v.value['pos/upiTotal']) === JSON.stringify(INCREMENT(-1250)),
          JSON.stringify(v.value['pos/upiTotal']));
    check('and it writes the visible reversal line',
          Object.keys(v.value).some(p => p.indexOf('pos/ledgerEntries/') === 0), trail(upi.h));
    check('a UPI bill comes off the UPI total and not the drawer',
          !('pos/cashDrawer' in v.value), Object.keys(v.value).join(', '));

    const cash = till('Cash');
    cash.api.voidBill('b1'); await settle();
    const c = cash.h.writes[0] || { value: {} };
    check('a cash bill comes off the drawer and not the UPI total',
          JSON.stringify(c.value['pos/cashDrawer']) === JSON.stringify(INCREMENT(-1250)) &&
          !('pos/upiTotal' in c.value), Object.keys(c.value).join(', '));
    note('written as two keys rather than one ternary, so the access map can place both');

    const twice = till('UPI');
    twice.api.voidBill('b1'); await settle();
    twice.api.voidBill('b1'); await settle();
    check('a second press reverses nothing further', twice.h.writes.length === 1, trail(twice.h));

    const elsewhere = till('UPI', true);
    elsewhere.api.voidBill('b1'); await settle();
    check('a bill voided elsewhere is refused against the database, not the cache',
          elsewhere.h.writes.length === 0 &&
          elsewhere.said.alerts.some(a => /already been voided/i.test(a)),
          trail(elsewhere.h) + ' · said: ' + (elsewhere.said.alerts.join(' / ') || '(nothing)'));
    note('voidBillsCache is a one-shot read — it says what was true when the list loaded');

    const both = till('UPI');
    both.api.voidBill('b1'); both.api.voidBill('b1'); await settle(); await settle();
    check('two presses, one behind the other, are one void and one question', both.h.writes.length === 1 && both.said.asked.length === 1,
          both.said.asked.length + ' asked · ' + trail(both.h));
    check('and the second one is told why nothing happened', both.said.alerts.some(a => /Still working/.test(a)), both.said.alerts.join(' / ') || '(nothing)');
    const meanwhile = till('UPI');
    meanwhile.said.asked.push = function(){ meanwhile.h.state['orders/history/b1/voided'] = true; return 0; };
    meanwhile.api.voidBill('b1'); await settle(); await settle();
    check('one voided on another device while the question was up is not taken off twice',
          meanwhile.h.writes.length === 0 && meanwhile.said.alerts.some(a => /already been voided/i.test(a)), trail(meanwhile.h));

    const refused = till('UPI', false, { down: true });
    refused.api.voidBill('b1'); await settle();
    check('a void the database turns away says that nothing was changed, and nothing was',
          refused.h.writes.length === 0 && refused.said.alerts.some(a => /Void failed/.test(a) && /Nothing was changed/.test(a)), refused.said.alerts.join(' / '));
    const quiet = till('UPI', false, { push: () => Promise.reject(new Error('offline')) });
    quiet.api.voidBill('b1'); await settle();
    check('and one that landed is never called failed because the notification was not sent',
          quiet.h.writes.length === 1 && !quiet.said.alerts.some(a => /failed/i.test(a)), quiet.said.alerts.join(' / '));

    // ---- the same bill, in everything it can be in
    const T = new Date(2026, 11, 3, 13, 20).getTime(), DEC = '2026-12', DAY = '2026-12-03';
    const KEY = T + '-b1';                                   // a bill's own time is in its key
    const PAYS = { ['pay-' + (T - 9000) + '-a']: { amt: 800, how: 'UPI', via: 'ila@hdfcbank', at: T - 9000 },
                   ['pay-' + T + '-b']: { amt: 450, how: 'Cash', at: T } };
    const upiPay = Object.keys(PAYS)[0], cashPay = Object.keys(PAYS)[1];
    const all = async (opts) => {
      const t = till('', false, Object.assign({
        key: KEY,
        bill: { payment: { total: 1250, method: 'Cash', verified: true, pays: clone(PAYS) }, tableOrAddress: 'Table 2' },
        seed: {
          'pos/bills': { x1: { id: T - 1, key: 'other' }, x2: { id: T, key: KEY, method: 'UPI + Cash' } },
          ['upiRouting/totals/' + DEC + '/ila@hdfcbank']: 5000,
          ['gst/byBill/' + KEY]: '2026-27/7',
          'gst/invoices/2026-27/7': { no: 'ILA/26-27/0007', seq: 7, fy: '2026-27', token: 'tok', status: 'issued' },
          ['orders/daily/' + DAY + '/type/Voided']: 0
        }
      }, opts));
      t.api.voidBill(KEY); await settle(); await settle();
      return { h: t.h, wrote: (t.h.writes[0] || { value: {} }).value, asked: t.said.asked.join(' ') };
    };

    const one = await all({ carry: { [upiPay]: { state: 'unverified' } } });
    const w = one.wrote;
    const has = (p) => Object.prototype.hasOwnProperty.call(w, p);
    const under = (p) => Object.keys(w).filter(x => x.indexOf(p) === 0);
    check('a bill that is in everything is still voided in one write', one.h.writes.length === 1 && one.h.writes[0].at === '', trail(one.h));
    check('what came by UPI comes off UPI, and the cash off the drawer',
          JSON.stringify(w['pos/upiTotal']) === JSON.stringify(INCREMENT(-800)) && JSON.stringify(w['pos/cashDrawer']) === JSON.stringify(INCREMENT(-450)),
          JSON.stringify([w['pos/upiTotal'], w['pos/cashDrawer']]));
    check('with a line for each', under('pos/ledgerEntries/').map(p => w[p].type + ' ' + w[p].amount).sort().join(', ') === 'void_cash -450, void_upi -800', JSON.stringify(under('pos/ledgerEntries/').map(p => w[p])));
    check('the account is put back in the month it was paid', JSON.stringify(w['upiRouting/totals/' + DEC + '/ila@hdfcbank']) === JSON.stringify(INCREMENT(-800)), under('upiRouting/').join(', '));
    check('the UPI payment is settled, and stops waiting for the bank', (w['upiReview/' + upiPay] || {}).void === true && (w['upiReview/' + upiPay] || {}).state === 'ignored' && w['pos/unverified/' + upiPay] === null, JSON.stringify(w['upiReview/' + upiPay]));
    check('the cash one was never waiting for it', !has('upiReview/' + cashPay));
    check('the till’s own copy of the bill is flagged, and only that one', w['pos/bills/x2/voided'] === true && !under('pos/bills/x1').length, under('pos/bills/').join(', '));
    check('the invoice and the customer’s copy are cancelled', w['gst/invoices/2026-27/7/status'] === 'cancelled' && w['gst/public/tok/status'] === 'cancelled', under('gst/').join(', '));
    check('the void log gets the bill', under('security/voids/').length === 1 && w[under('security/voids/')[0]].bill === KEY && w[under('security/voids/')[0]].value === 1250, JSON.stringify(w[under('security/voids/')[0]]));
    check('and the stored day is marked as out of date', has('orders/daily/' + DAY + '/type/Voided') && w['orders/daily/' + DAY + '/type/Voided'] === null, under('orders/daily/').join(', '));

    const kept = (await all({ carry: { [upiPay]: { state: 'verified', ref: '4122' } } })).wrote;
    check('a parked payment that has its credit is left for the Worker to file', !Object.keys(kept).some(p => p.indexOf('pos/unverified/') === 0) && !!kept['upiReview/' + upiPay], Object.keys(kept).join(', '));
    note('that row is what says the credit is spent, until it is in the archive');
    const came = async (carry, review) => /money did arrive/.test((await all({ carry: { [upiPay]: carry }, review: { [upiPay]: review } })).asked);
    check('the owner is told the money came when the bank said so, or when it was marked verified on this page — not on the till’s word',
          await came({ state: 'verified', ref: '4122' }) && await came({ state: 'unverified' }, { state: 'verified' }) && !(await came({ state: 'unverified' })));

    const lists = async (opts) => { const a = (await all(opts)).asked; return (/• (Analytics.*)/.exec(a) || [])[1] + (/stays in the till’s History, marked voided/.test(a) ? ', and kept in History' : ''); };
    const inCash = () => ({ payment: { total: 1250, method: 'Cash' }, tableOrAddress: 'Table 2' }), today = { 'pos/bills': { x: { key: KEY, method: 'Cash' } } };
    const read = [await lists(), await lists({ seed: {} }), await lists({ bill: inCash(), seed: today }), await lists({ bill: inCash(), seed: {} })];
    check('what it is about to leave is named, and where it stays: the till’s History, while its day is open', read.join(' ¦ ') ===
          'Analytics and UPI Payment Verification, and kept in History ¦ Analytics and UPI Payment Verification ¦ Analytics, and kept in History ¦ Analytics', read.join(' ¦ '));

    // Rules are deployed by hand and can be behind this page. A void must not be refused
    // for a place that is not there yet: one refused path takes the whole update with it.
    const behind = await all({ refuse: /^gst\/|^orders\/daily/ });
    check('a database whose rules do not know invoices or stored days yet still takes the void',
          behind.h.writes.length === 1 && !!behind.wrote['pos/upiTotal'] && !Object.keys(behind.wrote).some(p => /^gst\/|^orders\/daily/.test(p)), trail(behind.h));

    // ---- how a bill was paid, when it does not say
    const v2 = till('Cash').api.voidPays;
    const said = (x) => x.pays.map(p => p.how + ' ' + p.amt + (p.via ? ' ' + p.via : '')).join(' + ') + (x.ask ? ' ask ' + x.ask : '');
    const how = (payment, bill) => said(v2({ payment: Object.assign({ total: 420 }, payment) }, bill || null, T));
    const cases = [
      ['cash, and no account on it', { method: 'Cash' }, null, 'Cash 420'],
      ['UPI into one account', { method: 'UPI', upi: ['a@x'] }, null, 'UPI 420 a@x'],
      ['UPI, from before accounts were kept', { method: 'UPI' }, null, 'UPI 420'],
      ['closed in cash with an account on it: some of it was UPI', { method: 'Cash', upi: ['a@x'] }, null, ' ask 420'],
      ['two accounts', { method: 'UPI', upi: ['a@x', 'b@y'] }, null, ' ask 420'],
      ['closed by taking the last item off', { method: 'Partial/Cleared', upi: ['a@x'] }, null, ' ask 420'],
      ['the same, and the till still has what it called it', { method: 'Partial/Cleared', upi: ['a@x'] }, { method: 'UPI' }, 'UPI 420 a@x'],
      ['the till called it both', { method: 'UPI', upi: ['a@x'] }, { method: 'UPI + Cash' }, ' ask 420'],
      ['a pay link, 37 paise short on purpose', { method: 'UPI', pays: { p1: { amt: 419.63, how: 'UPI', via: 'a@x' } } }, null, 'UPI 419.63 a@x'],
      ['more was taken than the bill came to in the end', { method: 'Partial/Cleared', pays: { p1: { amt: 500, how: 'UPI', via: 'a@x' } } }, null, 'UPI 500 a@x'],
      ['part-paid, and then everything taken off it', { total: 0, method: 'Partial/Cleared', pays: { p1: { amt: 90, how: 'UPI', via: 'a@x' } } }, null, 'UPI 90 a@x'],
      ['part of it paid before payments were kept', { method: 'Cash', pays: { p2: { amt: 300, how: 'Cash' } } }, null, 'Cash 300 + Cash 120']
    ];
    const wrong = cases.filter(c => how(c[1], c[2]) !== c[3]);
    check('a bill that does not say how it was divided is asked about, and no other', !wrong.length, wrong.map(c => c[0] + ': ' + how(c[1], c[2]) + ', wanted ' + c[3]).join(' ¦ '));
    note(cases.length + ' shapes of bill');

    const OLD = { payment: { total: 420, method: 'Cash', upi: ['a@x'] }, tableOrAddress: 'Table 2' };
    const back = till('Cash', false, { bill: OLD, answers: ['wrong table', null] });
    back.api.voidBill('b1'); await settle();
    check('backing out of that question voids nothing', back.h.writes.length === 0, trail(back.h));
    const silly = till('Cash', false, { bill: OLD, answers: ['wrong table', ''] });
    silly.api.voidBill('b1'); await settle();
    check('and leaving it blank is not an answer', silly.h.writes.length === 0 && silly.said.alerts.some(a => /Enter an amount/.test(a)), trail(silly.h) + ' · said: ' + silly.said.alerts.join(' / '));
    const zero = till('Cash', false, { bill: OLD, answers: ['wrong table', '0'] });
    zero.api.voidBill('b1'); await settle();
    check('though “0” is: all of it was cash', zero.h.writes.length === 1 && JSON.stringify(zero.h.writes[0].value['pos/cashDrawer']) === JSON.stringify(INCREMENT(-420)) && !('pos/upiTotal' in zero.h.writes[0].value), trail(zero.h));
  }

  // ------------------------------------------------------- the add-ons that were sold
  {
    const box = { innerHTML: '' };
    const { renderAddonCounts } = buildModule([extractFunction(src, 'renderAddonCounts')],
      { document: { getElementById: () => box }, escapeHTML: String }, ['renderAddonCounts']);
    const line = (qty) => ({ Latte: { qty: qty, price: 200, mods: ['Oat milk'] } });
    renderAddonCounts({ a: { items: line(2) }, b: { items: line(5), voided: true }, c: { items: line(7), rejected: true } });
    check('an add-on on a voided bill, or on a website order that was declined, was not sold', /<td>Oat milk<\/td><td class="num">2<\/td>/.test(box.innerHTML), box.innerHTML);
  }

  done();
})();
