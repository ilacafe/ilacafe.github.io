// A voided bill is out of everything it was in.
//
// Voiding did three things: it flagged the bill in orders/history, took its total off
// the till, and wrote a line in the cash-up saying so. reversal.test.js holds those to
// being one write. What nothing asked is whether that was all of it — and it was not.
// Settling a bill puts it in nine places, and the other six went on counting it:
//
//   Analytics           never looked at the flag. The takings, the orders, the best
//                       sellers, the CSV — a voided bill was in all of them, and once
//                       its day was closed it was in the stored day total for good.
//   the UPI accounts    each account keeps a running total for the month and the year,
//                       and its cap is held to it. A void never came off it.
//   the payment list    a payment nobody had matched to the bank stayed in Needs review,
//                       the owner was told two hours later that it was unverified, and
//                       the next bank credit of the same amount could go to it instead
//                       of to a bill that stood.
//   the till’s History  still offered to send its receipt, and to invoice it.
//   its GST invoice     stayed issued, and went to the accountant.
//   the void log        lists what staff take off a bill, and never the bill itself.
//
// And the one place it did reach was wrong for a bill paid in two ways: the whole of it
// came off whichever way was used LAST. ₹240 by UPI and ₹180 in cash took ₹420 out of
// the drawer.
//
// So this is the three real screens on one database (test/shared-db.js): bills are
// settled on the till, voided from the owner's screen by pressing the button, and
// looked for everywhere, including in an Analytics that was open the whole time.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { chromium } = require('playwright');
const { ROOT, suite, readPage } = require('./helpers');
const { createServer } = require('./shared-db');
const G = require(path.join(ROOT, 'gst.js'));

const { check, note, done } = suite('Voiding a bill — out of everything it was in');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
                '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const web = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not here'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const CURRENT = 'ila.current@hdfcbank';      // the account that issues GST invoices
const SAVINGS = 'ila.one@okaxis';            // one that does not
const key = (v) => String(v).trim().toLowerCase().replace(/[.#$\[\]\/]/g, '_');
const two = (n) => String(n).padStart(2, '0');
const monthOf = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + two(d.getMonth() + 1); };
const dayOf = (ts) => monthOf(ts) + '-' + two(new Date(ts).getDate());
const at = (daysAgo, hour) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - daysAgo); d.setHours(hour); return d.getTime(); };
const PIN = '4821';
const SALT = /const PIN_SALT = "([^"]+)"/.exec(readPage('pos.html'))[1];
const PIN_HASH = crypto.createHash('sha256').update(SALT + PIN).digest('hex');
const FY = G.fyOf(Date.now());

const COFFEE = 'Filter Coffee', BUN = 'Croissant';
const PRICE = { [COFFEE]: 120, [BUN]: 180 };
const items = (n, m) => Object.assign({}, n ? { [COFFEE]: { qty: n, price: 120 } } : {}, m ? { [BUN]: { qty: m, price: 180 } } : {});
const worth = (it) => Object.keys(it).reduce((s, k) => s + it[k].qty * PRICE[k], 0);

// ---- the days before today, already closed
//
// Two of them, each with a day total stored in the shape it was stored in before any of
// this: no idea that a bill can be voided or an order declined, and counting both.
const closedBill = (ts, where, it, pay, extra) => [ts + '-' + Math.random().toString(36).slice(2, 7), Object.assign({
  timestamp: 'then', source: 'POS Walk-in', orderType: 'Dine-in', tableOrAddress: where, notes: '', items: it,
  payment: Object.assign({ total: worth(it), verified: true, ref: null }, pay)
}, extra || {})];
const YDAY = at(1, 13), OLD = at(3, 12);
const [Y1, y1] = closedBill(YDAY, 'Table 21', items(1, 2), { method: 'UPI', upi: [SAVINGS],
  pays: { ['pay-' + YDAY + '-aaaaa']: { amt: 480, how: 'UPI', via: SAVINGS, at: YDAY } } });
const [Y2, y2] = closedBill(YDAY + 3600000, 'Table 22', items(1, 0), { method: 'Cash' });
const [O1, o1] = closedBill(OLD, 'Table 31', items(5, 0), { method: 'UPI', upi: [CURRENT] },
  { voided: true, voidReason: 'rung up twice', voidBy: 'Owner', voidAt: OLD + 60000 });
const [O2, o2] = closedBill(OLD + 3600000, 'Table 32', items(0, 1), { method: 'Cash' });
const [O3, o3] = closedBill(OLD + 7200000, 'Takeaway — Farah', items(3, 0), { method: 'UPI' },
  { source: 'Web App', orderType: 'Takeaway', rejected: true, refundDue: true });       // declined, and it had been paid for
const oldRollup = (orders) => {
  const r = { rev: 0, orders: 0, pay: {}, type: { 'Dine-in': 0, Takeaway: 0, Delivery: 0 }, hour: new Array(24).fill(0), item: {} };
  for (const [k, o] of orders) {
    r.rev += o.payment.total; r.orders++; r.type['Dine-in']++;
    r.pay[o.payment.method] = (r.pay[o.payment.method] || 0) + o.payment.total;
    r.hour[new Date(parseInt(k)).getHours()]++;
    for (const n in o.items) { const i = r.item[n] || (r.item[n] = { q: 0, r: 0, o: 0 }); i.o++; i.q += o.items[n].qty; i.r += o.items[n].qty * o.items[n].price; }
  }
  return r;
};

(async () => {
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + web.address().port;
  const PREBUILT = '/opt/pw-browsers/chromium';
  const browser = await chromium.launch(fs.existsSync(PREBUILT) ? { executablePath: PREBUILT } : {});
  const pageErrors = [];
  const contexts = [];

  const totals = {};
  const book = (ts, vpa, n) => { const m = totals[monthOf(ts)] = totals[monthOf(ts)] || {}; m[key(vpa)] = (m[key(vpa)] || 0) + n; };
  book(Date.now(), SAVINGS, 3000); book(Date.now(), CURRENT, 5000);
  book(YDAY, SAVINGS, 480); book(OLD, CURRENT, 600);

  const srv = createServer({
    users: { u1: { role: 'cashier', name: 'Counter' }, owner: { role: 'admin', name: 'Owner' } },
    staff: { [PIN_HASH]: 'Priya' },
    menu: { Coffee: { [COFFEE]: { price: 120, routing: 'barista' } }, Bakes: { [BUN]: { price: 180, routing: 'chef' } } },
    settings: { upiList: [CURRENT, SAVINGS] },
    upiRouting: {
      config: {
        [key(CURRENT)]: { id: CURRENT, label: 'HDFC Current', bank: 'hdfc 1234', active: true, monthlyCap: 0, yearlyCap: 0 },
        [key(SAVINGS)]: { id: SAVINGS, label: 'Axis Savings', bank: 'axis 8020', active: true, monthlyCap: 100000, yearlyCap: 1000000 }
      },
      totals: totals
    },
    gst: { settings: { legalName: 'Proprietor Name', tradeName: 'ILA', address: 'Rajpur Road, Dehradun, Uttarakhand',
      gstin: '05CPEPP3821F1Z4', prefix: 'ILA', sac: '996331', rate: 5, mode: 'accounts', accounts: { [key(CURRENT)]: true } } },
    pos: { cashDrawer: 1000, upiTotal: 0 },
    orders: {
      history: { [Y1]: y1, [Y2]: y2, [O1]: o1, [O2]: o2, [O3]: o3 },
      daily: { [dayOf(YDAY)]: oldRollup([[Y1, y1], [Y2, y2]]), [dayOf(OLD)]: oldRollup([[O1, o1], [O2, o2], [O3, o3]]) }
    }
  });

  async function open(name, page, uid) {
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
    contexts.push(ctx);
    const p = await ctx.newPage();
    p.on('pageerror', e => { pageErrors.push(name + ': ' + String(e.message || e).split('\n')[0]); });
    if (uid) await p.addInitScript((u) => { window.__TILL_UID = u; }, uid);
    // The charts come from somebody else's server. What they were asked to draw is the
    // question, so that is what this keeps.
    await p.addInitScript(() => {
      window.__drawn = {};
      window.Chart = function (c, cfg) { const id = c && c.canvas && c.canvas.id; window.__drawn[id] = cfg; this.destroy = () => { delete window.__drawn[id]; }; this.update = () => {}; this.resize = () => {}; };
      window.Chart.defaults = { font: {}, plugins: {} }; window.Chart.register = () => {};
    });
    await srv.attach(p, name);
    await p.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await p.goto(base + '/' + page, { waitUntil: 'domcontentloaded' });
    return p;
  }
  // Dialogs answer themselves, and what they said is kept: the owner is about to reverse
  // money on the strength of it. __answers are given first, one to each question typed.
  const answering = (p, text) => p.evaluate((text) => {
    window.__told = [];
    window.ilaToast = (m) => { window.__told.push(String(m)); };
    window.ilaTell = (t, d) => { window.__told.push(String(t) + ' — ' + (d || '')); return Promise.resolve(); };
    window.ilaAsk = (t, d) => { window.__told.push(String(t) + ' — ' + (d || '')); return Promise.resolve(true); };
    window.ilaAskText = (t, d) => { window.__told.push(String(t) + ' — ' + (d || '')); return Promise.resolve((window.__answers || []).shift() || text); };
    if (window.showToast) {
      const real = window.showToast;
      window.showToast = function (t, d) { window.__told.push(String(t) + ' — ' + (d || '')); try { return real.apply(this, arguments); } catch (e) {} };
      try { showToast = window.showToast; } catch (e) {}
    }
  }, text);
  const told = async (p) => { const s = await p.evaluate(() => { const t = window.__told.join(' ¦ '); window.__told = []; return t; }); return s; };
  const quiet = async (ms) => { await sleep(ms || 400); await srv.settle(); await sleep(80); await srv.settle(); };

  try {
    const T = await open('till', 'pos.html');
    await T.waitForFunction(() => window.currentStaff && window.currentStaff.role && window.gstSettings && window.gstSettings.gstin, null, { timeout: 15000 });
    const O = await open('owner', 'admin.html', 'owner');
    await O.waitForFunction(() => /Axis Savings/.test((document.getElementById('upi-routing-list') || {}).textContent || ''), null, { timeout: 15000 });
    const N = await open('analytics', 'analytics.html', 'owner');
    await N.waitForFunction(() => { const e = document.getElementById('k-ord'); return e && /[1-9]/.test(e.textContent); }, null, { timeout: 15000 });
    await answering(T, PIN); await answering(O, 'wrong table');

    // ---------------------------------------------------------------- what is counted where
    const acct = (vpa, ts) => srv.get('upiRouting/totals/' + monthOf(ts || Date.now()) + '/' + key(vpa)) || 0;
    const money = () => ({ upi: srv.get('pos/upiTotal') || 0, cash: srv.get('pos/cashDrawer') || 0, savings: acct(SAVINGS), current: acct(CURRENT) });
    const less = (a, b) => ({ upi: r2(a.upi - b.upi), cash: r2(a.cash - b.cash), savings: r2(a.savings - b.savings), current: r2(a.current - b.current) });
    const r2 = (n) => Math.round(n * 100) / 100;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const nil = { upi: 0, cash: 0, savings: 0, current: 0 };
    const cups = () => T.evaluate(() => document.getElementById('cups-display').innerText);

    const range = async (p, r) => { await p.evaluate((r) => document.querySelector('.range-chip[data-range="' + r + '"]').click(), r); await quiet(700); };
    const seen = (p) => p.evaluate(() => {
      const num = (id) => parseInt(String((document.getElementById(id) || {}).textContent || '').replace(/[^0-9-]/g, ''), 10) || 0;
      const text = (id) => ((document.getElementById(id) || {}).textContent || '').replace(/\s+/g, ' ').trim();
      const chart = (id) => { const c = window.__drawn[id]; return c ? c.data.datasets[0].data.reduce((a, b) => a + b, 0) : 0; };
      return { rev: num('k-rev'), orders: num('k-ord'), items: num('k-itm'), txns: text('txn-body'), count: text('txn-count'), top: text('top-body'),
               voids: text('void-body'), drill: text('drill-stats'), trend: chart('chart-revenue'), split: chart('chart-payment'), cats: chart('chart-category'),
               hours: chart('chart-hours'), types: chart('chart-type'), days: chart('chart-weekday') };
    });
    // The same figures, added up here from what the database holds.
    const truth = () => {
      const h = srv.get('orders/history') || {}; const t = { rev: 0, orders: 0, items: 0, sold: { [COFFEE]: 0, [BUN]: 0 } };
      for (const k in h) { if (h[k].voided || h[k].rejected) continue; t.rev += h[k].payment.total; t.orders++; for (const n in h[k].items) { t.items += h[k].items[n].qty; t.sold[n] += h[k].items[n].qty; } }
      return t;
    };
    // The card below the best sellers opens on one of them and says how many it sold.
    const drilled = (s, t) => { const m = /^(.+?) · (\d+) sold/.exec(s.drill); return !!m && t.sold[m[1]] === +m[2]; };
    // The file "Item lines" saves, as text.
    const itemLines = (p) => p.evaluate(async () => {
      const make = URL.createObjectURL, press = HTMLAnchorElement.prototype.click; let blob = null;
      URL.createObjectURL = (b) => { blob = b; return 'blob:x'; }; HTMLAnchorElement.prototype.click = function () {};
      try { window.exportItemLines(); } finally { URL.createObjectURL = make; HTMLAnchorElement.prototype.click = press; }
      return blob ? blob.text() : '';
    });
    const agrees = (s, t) => s.rev === t.rev && s.orders === t.orders && s.items === t.items &&
                             s.trend === t.rev && s.split === t.rev && s.hours === t.orders && s.types === t.orders && s.days === t.orders && drilled(s, t);
    const say = (s, t) => 'page ₹' + s.rev + ' in ' + s.orders + ' orders, ' + s.items + ' items (trend ' + s.trend + ', payment split ' + s.split +
                          ', by hour ' + s.hours + ', “' + s.drill + '”); the bills that stand: ₹' + t.rev + ' in ' + t.orders + ', ' + t.items + ' items, ' + JSON.stringify(t.sold);

    // ---------------------------------------------------------------- settling, on the till
    const seat = async (table, it) => { srv.write('pos/activeTables/' + table, { items: it, total: worth(it), paid: 0, notes: '' }); await quiet(200); };
    const byUPI = async (table, amount, vpa, opts) => {
      opts = opts || {};
      await T.evaluate(async ([table, amount, vpa, tip, wait]) => {
        window.getRandomUPI = () => vpa;
        window.openCheckout(table); window.payWithUPI(amount);
        if (tip) await window.setTip(tip);
        if (!wait) await window.confirmUPIPayment();
      }, [table, amount, vpa, opts.tip || 0, !!opts.credit]);
      if (opts.credit) { srv.write('payments/incoming/' + opts.credit.ref, Object.assign({ at: Date.now(), bankTime: Date.now() }, opts.credit)); await quiet(1300); }
      await quiet(500);
    };
    const byCash = async (table, amount) => {
      await T.evaluate(([table, amount]) => { window._settlingCash = false; window.openCheckout(table); window.payWithCash(amount); }, [table, amount]);
      await quiet(500);
    };
    const billFor = (where) => { const h = srv.get('orders/history') || {}; return Object.keys(h).sort().reverse().find(k => h[k].tableOrAddress === where); };
    const lines = (type) => Object.values(srv.get('pos/ledgerEntries') || {}).filter(e => !type || e.type === type);
    const bill = (k) => Object.values(srv.get('pos/bills') || {}).find(b => b.key === k) || null;

    // ---------------------------------------------------------------- voiding, on the owner's screen
    async function press(k) {
      await O.evaluate(() => { const d = document.getElementById('void-bill-details'); if (d.open) window.loadVoidBills(); else d.open = true; });
      await O.waitForFunction((k) => !!document.querySelector('#void-bill-list button[onclick*="' + k + '"]'), k, { timeout: 4000 }).catch(() => {});
      const there = await O.evaluate((k) => { const b = document.querySelector('#void-bill-list button[onclick*="' + k + '"]'); if (b) b.click(); return !!b; }, k);
      await quiet(700);
      return there;
    }
    const uv = async (tab) => { await O.evaluate((t) => window.uvSetTab(t), tab); return O.evaluate(() => document.getElementById('upi-verify-list').innerText.replace(/\s+/g, ' ')); };

    // ==================================================== one bill, paid by UPI, confirmed by hand
    {
      const before = money(), cupsBefore = await cups(), was = await seen(N);
      await seat('4', items(2, 1));
      await byUPI('4', null, SAVINGS);
      const k = billFor('Table 4');
      await range(N, '30d');          // a range ends at the moment it was picked
      check('a ₹420 UPI bill is in the day’s UPI, its account’s month and Analytics when it is settled',
            same(less(money(), before), { upi: 420, cash: 0, savings: 420, current: 0 }) && (await seen(N)).rev === was.rev + 420,
            JSON.stringify(less(money(), before)) + ', analytics ₹' + was.rev + ' → ₹' + (await seen(N)).rev);
      check('and waiting in the owner’s payment list', /₹420/.test(await uv('review')), await uv('review'));

      await press(k);
      check('voided: the day’s UPI is what it was before the bill, and the drawer was never in it',
            money().upi === before.upi && money().cash === before.cash, JSON.stringify(less(money(), before)));
      check('the account it was paid into is too', money().savings === before.savings, 'off by ₹' + (money().savings - before.savings));
      note('the monthly and yearly caps are held to that figure, and so is which account the next customer is given');
      check('the payment is not waiting to be verified any more', !/₹420/.test(await uv('review')), await uv('review'));
      const set = await uv('ignored');
      check('it is kept where decided ones are, and says why', /₹420/.test(set) && /void/i.test(set) && /wrong table/.test(set), set);
      const kpi = await O.evaluate(() => document.getElementById('upi-verify-kpis').innerText.replace(/\s+/g, ' '));
      check('and it is not in what is unverified today', /₹0/.test(kpi), kpi);

      const s = await seen(N), t = truth();
      check('Analytics, open the whole time, has dropped it from every figure', agrees(s, t), say(s, t));
      const file = await itemLines(N);
      check('from its list of transactions, and the file it exports', !/Table 4/.test(s.txns) && /Table 22/.test(file) && !/Table 4/.test(file), s.txns.slice(0, 160) + ' … ' + file.slice(0, 200));
      await range(N, '30d');
      const log = (await seen(N)).voids;
      check('the void log has the bill, with who, why and how much', /Table 4/.test(log) && /Owner/.test(log) && /wrong table/.test(log) && /₹420/.test(log), log);

      check('the till’s record of the bill says it was voided', !!(bill(k) && bill(k).voided), JSON.stringify(bill(k)));
      check('its cups are off the day’s count', await cups() === cupsBefore, cupsBefore + ' → ' + await cups());
      await T.evaluate(() => window.openPastBills());
      const row = await T.evaluate(() => [...document.querySelectorAll('#past-bills-list .active-bill-item')].map(r => r.innerText.replace(/\s+/g, ' ')).find(x => /Table 4/.test(x)) || '');
      check('and History says so on the till', /void/i.test(row), row || '(not in the list)');
      const opened = await T.evaluate(async () => {
        const b = window.pastBills.find(x => x.table === 'Table 4'); window.viewPastBill(b.id);
        const shown = document.getElementById('view-past-bill-modal').innerText.replace(/\s+/g, ' ');
        window.__told = []; await window.openGstInvoice();
        const form = document.getElementById('gst-invoice-modal').classList.contains('active') && !document.getElementById('gst-inv-form').hidden;
        return { shown, form };
      });
      check('opened, it says it was voided and why', /void/i.test(opened.shown) && /wrong table/.test(opened.shown), opened.shown);
      check('and a voided bill is not offered an invoice', !opened.form);
      check('the cash-up keeps both sides: what was taken, and what was given back',
            lines('upi_income').length === 1 && lines('void_upi').length === 1 && lines('void_upi')[0].amount === -420, JSON.stringify(lines()));
      const cashUp = await T.evaluate(() => { window.closeModal('view-past-bill-modal'); window.openModal('cash-modal'); renderLedger(); const t = document.getElementById('ledger-list').innerText.replace(/\s+/g, ' '); window.closeModal('cash-modal'); return t; });
      check('and does not go on saying the payment is waiting for the bank', /UPI: Table 4 \(UPI\) ?voided/.test(cashUp) && !/⏳/.test(cashUp), cashUp);
      await told(O);
    }

    // ==================================================== part UPI, part cash
    //
    // Which way round matters: the bill was reversed out of whichever way it was paid
    // LAST, all of it.
    for (const [table, first] of [['5', 'UPI'], ['6', 'Cash']]) {
      const before = money();
      await seat(table, items(2, 1));
      if (first === 'UPI') { await byUPI(table, 240, CURRENT); await byCash(table, null); }
      else { await byCash(table, 180); await byUPI(table, null, CURRENT); }
      const k = billFor('Table ' + table);
      const took = less(money(), before);
      check('₹240 by UPI and ₹180 in cash, ' + (first === 'UPI' ? 'cash' : 'UPI') + ' last, is booked to each',
            same(took, { upi: 240, cash: 180, savings: 0, current: 240 }), JSON.stringify(took));
      const ref = srv.get('gst/byBill/' + k);
      check('and invoiced, because the current account was paid', !!ref && srv.get('gst/invoices/' + ref + '/status') === 'issued', String(ref));

      const v0 = [lines('void_upi').length, lines('void_cash').length];
      await press(k);
      check('voided, each side gets back exactly what it took', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
      check('with a line in the cash-up for each', lines('void_upi').length === v0[0] + 1 && lines('void_cash').length === v0[1] + 1 &&
            lines('void_upi').some(e => e.voidOf === k && e.amount === -240) && lines('void_cash').some(e => e.voidOf === k && e.amount === -180),
            JSON.stringify(lines().filter(e => e.voidOf === k)));
      const inv = srv.get('gst/invoices/' + ref) || {};
      check('its GST invoice is cancelled, with the reason, and keeps its number', inv.status === 'cancelled' && /wrong table/.test(inv.cancelReason || '') && inv.no === G.invoiceNo('ILA', FY, inv.seq),
            JSON.stringify({ no: inv.no, status: inv.status, why: inv.cancelReason }));
      check('and so is the copy the customer’s link shows', (srv.get('gst/public/' + inv.token) || {}).status === 'cancelled');
      const said = await told(O);
      check('the owner was told what would come off, and that the invoice goes', /₹240/.test(said) && /₹180/.test(said) && new RegExp(inv.no).test(said), said);
    }

    // ==================================================== two of the café's accounts on one bill
    {
      const before = money();
      await seat('7', items(2, 1));
      await byUPI('7', 120, SAVINGS); await byUPI('7', null, CURRENT);
      check('a bill paid into two accounts is counted in each', same(less(money(), before), { upi: 420, cash: 0, savings: 120, current: 300 }), JSON.stringify(less(money(), before)));
      await press(billFor('Table 7'));
      check('and comes off each', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
      check('both payments leave the list', !/Table 7/.test(await uv('review')), await uv('review'));
    }

    // ==================================================== matched to the bank, with a tip
    {
      const before = money();
      await seat('8', items(2, 1));
      await byUPI('8', null, SAVINGS, { tip: 10, credit: { ref: '412200000008', amount: 430, bank: 'axis', acct: '8020', payer: 'ANIL' } });
      const k = billFor('Table 8');
      check('a payment the bank confirmed, tip and all, is ₹430 in', less(money(), before).upi === 430 && less(money(), before).savings === 430, JSON.stringify(less(money(), before)));
      await told(O);
      await press(k);
      check('voiding the bill gives back the bill, and leaves the staff their tip', same(less(money(), before), { upi: 10, cash: 0, savings: 10, current: 0 }), JSON.stringify(less(money(), before)));
      check('the owner is warned that this money did arrive', /did arrive|really arrived/i.test(await told(O)));
      check('and it is not among the verified payments', !/Table 8/.test(await uv('auto')), await uv('auto'));
      const line = lines('upi_income').find(e => /Table 8/.test(e.reason));
      check('though the cash-up still says which credit it was', !!line && line.state === 'verified' && line.ref === '412200000008', JSON.stringify(line));
    }
    {
      await seat('9', items(1, 0));
      await byUPI('9', null, SAVINGS);
      await told(O);
      await press(billFor('Table 9'));
      check('a payment only the till vouched for is not called bank-verified', !/did arrive|bank-verified/i.test(await told(O)));
    }

    // ==================================================== a pay link, which is a few paise short
    {
      const before = money();
      srv.write('pos/activeTables/10', { items: items(2, 1), total: 420, paid: 0, notes: '',
        payLink: { vpa: SAVINGS, amount: 419.63, at: Date.now(), sent: [{ vpa: SAVINGS, amount: 419.63, due: 420, at: Date.now(), phone: '9990001111' }] } });
      await quiet(300);
      srv.write('payments/incoming/412200000010', { ref: '412200000010', amount: 419.63, at: Date.now(), bankTime: Date.now(), bank: 'axis', acct: '8020', payer: 'RAVI' });
      await quiet(1200);
      check('a pay link books itself at the paise it was paid', less(money(), before).upi === 419.63, JSON.stringify(less(money(), before)));
      await press(billFor('Table 10'));
      check('and is given back at the paise, not the rupee', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
    }

    // ==================================================== a prepaid order from the website
    {
      const before = money();
      srv.write('orders/pendingWeb/w1', { orderType: 'Takeaway', tableOrAddress: 'Takeaway — Anil', items: items(2, 1), total: 420, gated: true, phone: '9990001111',
        upiId: CURRENT, trackId: 'tk-anil', billedAt: Date.now() - 60000, createdAt: Date.now() - 90000 });
      await quiet(400);
      srv.write('payments/incoming/412200000011', { ref: '412200000011', amount: 420, at: Date.now(), bankTime: Date.now() - 5000, bank: 'hdfc', acct: '1234', payer: 'ANIL' });
      await quiet(1000);
      await T.evaluate(() => window.acceptWebOrder('w1'));
      await quiet(1200);
      const k = billFor('Takeaway — Anil');
      check('a web order paid by UPI is booked once and becomes a bill', !!k && same(less(money(), before), { upi: 420, cash: 0, savings: 0, current: 420 }), String(k) + ' ' + JSON.stringify(less(money(), before)));
      const ref = srv.get('gst/byBill/' + k);
      await press(k);
      check('voided, it is out of the day’s UPI and the account', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
      check('out of the payment list', !/Anil/.test(await uv('auto')) && !/Anil/.test(await uv('review')), await uv('auto'));
      check('and its invoice is cancelled', !!ref && srv.get('gst/invoices/' + ref + '/status') === 'cancelled', String(ref) + ' ' + srv.get('gst/invoices/' + ref + '/status'));
    }

    // ==================================================== a website order the café declined
    //
    // It never became a bill, so there is nothing to void. It is kept in the history marked
    // declined, with the customer's money on it if they had paid, and Analytics counted it as
    // a sale: an order, its items, and the money that was owed back.
    {
      await range(N, '30d');
      const was = await seen(N);
      srv.write('orders/pendingWeb/w2', { orderType: 'Takeaway', tableOrAddress: 'Takeaway — Meera', items: items(3, 0), total: 360, gated: true, phone: '9990001112',
        upiId: CURRENT, trackId: 'tk-meera', billedAt: Date.now() - 60000, createdAt: Date.now() - 90000 });
      srv.write('orders/pendingWeb/w3', { orderType: 'Takeaway', tableOrAddress: 'Takeaway — Kabir', items: items(0, 1), total: 180, gated: true, phone: '9990001113',
        trackId: 'tk-kabir', createdAt: Date.now() - 90000 });
      await quiet(400);
      srv.write('payments/incoming/412200000012', { ref: '412200000012', amount: 360, at: Date.now(), bankTime: Date.now() - 5000, bank: 'hdfc', acct: '1234', payer: 'MEERA' });
      await quiet(1000);
      await T.evaluate(() => window.rejectWebOrder('w2')); await quiet(1000);
      await T.evaluate(() => window.rejectWebOrder('w3')); await quiet(1000);
      const declined = Object.values(srv.get('orders/history') || {}).filter(o => o.rejected && /Meera|Kabir/.test(o.tableOrAddress));
      const owed = Object.values(srv.get('orders/refundsDue') || {});
      check('two website orders declined on the till are kept as that, one of them with ₹360 to give back',
            declined.length === 2 && declined.some(o => o.payment.total === 360) && owed.length === 1 && owed[0].amount === 360 && owed[0].status === 'due', JSON.stringify([declined, owed]));
      await range(N, '30d');
      const s = await seen(N), t = truth(), file = await itemLines(N);
      check('neither is in any figure in Analytics', agrees(s, t) && s.rev === was.rev && s.orders === was.orders, say(s, t) + '; it was ₹' + was.rev + ' in ' + was.orders);
      check('nor in its list of transactions, or the file it exports', /Table 22/.test(file) && !/Meera|Kabir|Farah/.test(s.txns + file), s.txns.slice(0, 200) + ' … ' + file.slice(0, 200));
    }

    // ==================================================== a bill the last item-void closed
    {
      const before = money();
      await seat('11', items(2, 1));
      await byUPI('11', 240, SAVINGS);
      await T.evaluate(async (n) => { await window.removeTableItem('11', n); }, BUN);
      await quiet(900);
      const k = billFor('Table 11');
      check('taking the last unpaid item off closes the bill', !!k && srv.get('pos/activeTables/11') === null);
      await press(k);
      check('voided, its UPI comes off UPI and not out of the drawer', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
    }
    {
      // One thing on the table, half of it paid by the first of two friends, and then it never
      // came. The table used to go without a bill, and the ₹90 stayed in UPI for good.
      const before = money();
      await seat('24', items(0, 1));
      await byUPI('24', 90, SAVINGS);
      await told(T);
      await T.evaluate(async (n) => { await window.removeTableItem('24', n); }, BUN);
      await quiet(900);
      const k = billFor('Table 24'), said = await told(T);
      check('the only item off a part-paid table leaves a bill, with the payment on it',
            !!k && srv.get('pos/activeTables/24') === null && same(less(money(), before), { upi: 90, cash: 0, savings: 90, current: 0 }), JSON.stringify(less(money(), before)));
      check('and the cashier is told what to do about the money', /₹90 was already paid/.test(said) && /Void a Bill/.test(said), said);
      const there = await press(k), asked = await told(O);
      check('the owner can void it, for what was paid', there && /₹90/.test(asked), asked);
      check('and then it is out of UPI and the account', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
    }
    {
      // Nothing paid and everything taken off was never a sale: no bill, and nothing to void.
      await seat('25', items(1, 0));
      await T.evaluate(async (n) => { await window.removeTableItem('25', n); }, COFFEE);
      await quiet(700);
      check('an unpaid table with everything off it leaves no bill', srv.get('pos/activeTables/25') === null && !billFor('Table 25'));
    }

    // ==================================================== two tables merged, one of them part-paid
    {
      const before = money();
      await seat('12', items(2, 0)); await seat('13', items(0, 1));
      await byUPI('12', 120, SAVINGS);
      await T.evaluate(async () => { window.openCheckout('12'); await window.confirmMoveTable('13'); });
      await quiet(900);
      await byCash('13', null);
      const k = billFor('Table 13');
      check('two tables merged are one bill, paid both ways', !!k && same(less(money(), before), { upi: 120, cash: 300, savings: 120, current: 0 }), JSON.stringify(less(money(), before)));
      await press(k);
      check('voided, the payment made before the merge comes off too', same(less(money(), before), nil), JSON.stringify(less(money(), before)));
    }

    // ==================================================== the bank credit that comes afterwards
    //
    // A ₹120 bill voided, and a ₹120 bill that stands, both into the same account and both
    // confirmed by hand. One credit arrives. It is for the bill that stands.
    {
      await seat('14', items(1, 0)); await byUPI('14', null, SAVINGS);
      await press(billFor('Table 14'));
      srv.write('payments/incoming/412200000014', { ref: '412200000014', amount: 120, at: Date.now(), bankTime: Date.now(), bank: 'axis', acct: '8020', payer: 'SOMEONE' });
      await quiet(900);
      const claim = () => srv.get('payments/claims/412200000014');
      const voided = lines('upi_income').find(e => /Table 14/.test(e.reason));
      check('a voided bill takes no bank credit', claim() === null && voided.state !== 'verified', 'claim ' + claim() + ', line ' + JSON.stringify(voided));
      await seat('15', items(1, 0)); await byUPI('15', null, SAVINGS);
      await quiet(600);
      const stands = lines('upi_income').find(e => /Table 15/.test(e.reason));
      check('so the credit is there for the bill that stands', !!stands && stands.state === 'verified' && stands.ref === '412200000014', JSON.stringify(stands));
    }
    {
      // The other way round: both unverified when the one credit lands, so the till cannot
      // say whose it is, and rightly gives it to neither. Voiding one of them is the answer.
      await seat('17', items(0, 1)); await byUPI('17', null, SAVINGS);
      await seat('18', items(0, 1)); await byUPI('18', null, SAVINGS);
      srv.write('payments/incoming/412200000018', { ref: '412200000018', amount: 180, at: Date.now(), bankTime: Date.now(), bank: 'axis', acct: '8020', payer: 'SOMEONE' });
      await quiet(900);
      const line = (n) => lines('upi_income').find(e => e.reason === 'Table ' + n + ' (UPI)') || {};
      check('one credit and two sales of that amount: neither is given it', line(17).state === 'unverified' && line(18).state === 'unverified');
      await press(billFor('Table 17'));
      await quiet(600);
      check('one of them voided, the credit is the other’s', line(17).state === 'unverified' && line(18).state === 'verified' && line(18).ref === '412200000018', JSON.stringify([line(17), line(18)]));
    }

    // ==================================================== an account set right by hand already
    {
      await seat('19', items(2, 1)); await byUPI('19', null, SAVINGS);
      const was = acct(SAVINGS);
      srv.write('upiRouting/totals/' + monthOf(Date.now()) + '/' + key(SAVINGS), 100);
      await quiet(300);
      await press(billFor('Table 19'));
      check('an account’s month is never taken below nothing', srv.get('upiRouting/totals/' + monthOf(Date.now()) + '/' + key(SAVINGS)) === 0, String(acct(SAVINGS)));
      srv.write('upiRouting/totals/' + monthOf(Date.now()) + '/' + key(SAVINGS), was - 420);
      await quiet(300);
    }

    // ==================================================== a bill from before payments were kept on it
    //
    // Rung up this morning, on the build before this one: the record has the last payment's
    // method and the accounts paid, and nothing about how it was divided.
    {
      const ts = Math.max(Date.now() - 60000, at(0, 0)), k = ts + '-older';
      const payId = 'pay-' + (ts - 5000) + '-older';
      srv.write('orders/history/' + k, { timestamp: 'today', source: 'POS Walk-in', orderType: 'Dine-in', tableOrAddress: 'Table 23', notes: '', items: items(2, 1),
        payment: { method: 'Cash', total: 420, verified: true, ref: null, upi: [SAVINGS] } });
      srv.write('pos/bills/older', { id: ts, key: k, table: 'Table 23', date: 'today', items: items(2, 1), total: 420, notes: '', method: 'UPI + Cash', upi: [SAVINGS] });
      srv.write('pos/ledgerEntries/older', { date: 'today', type: 'upi_income', amount: 240, reason: 'Table 23 (UPI)', ts: ts - 5000, payId: payId, state: 'unverified', bankTag: 'axis 8020' });
      await quiet(400);
      const before = money();
      await told(O);
      await O.evaluate(() => { window.__answers = ['wrong table', '₹9000']; });
      await press(k);
      check('more than the bill came to is not believed, and nothing is voided', same(less(money(), before), nil) && !srv.get('orders/history/' + k + '/voided'), JSON.stringify(less(money(), before)));
      await told(O);
      await O.evaluate(() => { window.__answers = ['wrong table', '₹240']; });
      await press(k);
      const said = await told(O);
      check('how it was divided is asked, not guessed', /How much was paid by UPI to Axis Savings/.test(said) && /₹420/.test(said), said);
      check('and each side gives back its part', same(less(before, money()), { upi: 240, cash: 180, savings: 240, current: 0 }), JSON.stringify(less(before, money())));
      check('its payment is found in the list by what it says', /void/i.test((srv.get('upiReview/' + payId) || {}).note || ''), JSON.stringify(srv.get('upiReview/' + payId)));
    }

    // ==================================================== a day that is already closed
    {
      const N2 = await open('analytics, all time', 'analytics.html', 'owner');
      await N2.waitForFunction(() => { const e = document.getElementById('k-ord'); return e && /[1-9]/.test(e.textContent); }, null, { timeout: 15000 });
      await range(N2, 'all');
      let s = await seen(N2), t = truth();
      check('All time does not count a bill voided or an order declined before any of this', agrees(s, t), say(s, t));
      note('their day had been added up and stored with both in it, and nothing ever looked again');
      check('and the day is stored right from now on', (srv.get('orders/daily/' + dayOf(OLD)) || {}).rev === 180, JSON.stringify(srv.get('orders/daily/' + dayOf(OLD))));

      // The rest of that bill: its account still counts it, and nothing said it could be done.
      const had = acct(CURRENT, OLD), till = money();
      await told(O);
      await press(O1);
      const asked = await told(O);
      check('a bill voided when a void only reached the till can be finished', acct(CURRENT, OLD) === had - 600, '₹' + had + ' → ₹' + acct(CURRENT, OLD) + ' — ' + asked);
      check('which leaves the till alone: that part was done', money().upi === till.upi && money().cash === till.cash && !lines().some(e => e.voidOf === O1), JSON.stringify(less(money(), till)));
      check('and says to stop if it has been put right by hand', /by hand/.test(asked), asked);
      const entry = Object.values(srv.get('security/voids') || {}).find(v => v.bill === O1) || {};
      check('it goes in the void log as it happened: then, by whom, and why', entry.ts === OLD + 60000 && entry.by === 'Owner' && entry.reason === 'rung up twice', JSON.stringify(entry));
      check('and there is nothing left to press', !(await press(O1)) && acct(CURRENT, OLD) === had - 600);

      const m = acct(SAVINGS, YDAY), upi = money().upi;
      await told(O);
      await press(Y1);
      check('a bill from a closed day comes off the account in the month it was paid', acct(SAVINGS, YDAY) === m - 480, '₹' + m + ' → ₹' + acct(SAVINGS, YDAY));
      check('and off today’s UPI, which is the day that is still open', money().upi === upi - 480, '₹' + upi + ' → ₹' + money().upi);
      s = await seen(N2); t = truth();
      check('All time, already on screen, drops it', agrees(s, t), say(s, t));
      check('from its transactions too', !/Table 21/.test(s.txns), s.txns.slice(0, 200));
      check('and the day is stored without it', (srv.get('orders/daily/' + dayOf(YDAY)) || {}).rev === 120, JSON.stringify(srv.get('orders/daily/' + dayOf(YDAY))));
      // Another screen was adding that day up when the void landed, and stored what it had
      // already read. The stored day looks current and has the bill in it.
      const lateDay = Object.assign({}, srv.get('orders/daily/' + dayOf(YDAY)));
      srv.write('orders/history/' + Y2 + '/voided', true);
      srv.write('orders/daily/' + dayOf(YDAY), lateDay);
      srv.write('security/voids/late', { ts: Date.now(), time: 'now', table: 'Table 22', item: 'Whole bill', value: 120, reason: 'x', by: 'Owner', bill: Y2 });
      await quiet(900);
      s = await seen(N2); t = truth();
      check('a stored day that looks current is still added up again when one of its bills is voided', agrees(s, t) && (srv.get('orders/daily/' + dayOf(YDAY)) || {}).rev === 0, say(s, t));
      const N3 = await open('analytics, opened after', 'analytics.html', 'owner');
      await N3.waitForFunction(() => { const e = document.getElementById('k-ord'); return e && /[1-9]/.test(e.textContent); }, null, { timeout: 15000 });
      s = await seen(N3); t = truth();
      check('opened afresh, the last 30 days agree', agrees(s, t), say(s, t));
      await range(N3, 'all');
      s = await seen(N3);
      check('and so does All time', agrees(s, t), say(s, t));
    }

    // ==================================================== closing the day
    {
      await seat('16', items(1, 0)); await byUPI('16', null, SAVINGS);         // stays unverified: parked at closing
      await quiet(300);
      const k = billFor('Table 16');
      const pay = lines('upi_income').find(e => /Table 16/.test(e.reason));
      const all = Object.values(srv.get('pos/bills') || {});
      const standing = all.filter(b => !(srv.get('orders/history/' + b.key) || {}).voided).length;
      check('the day has bills that stand and bills that were voided', standing > 0 && standing < all.length, standing + ' of ' + all.length);
      await T.evaluate(() => { window.promptEOD(); });
      await quiet(2500);
      const sum = Object.values(srv.get('pos/eodSummary') || {})[0] || {};
      check('the closing counts the bills that stand', sum.bills === standing, sum.bills + ' counted, ' + standing + ' stand, ' + all.length + ' were rung up');
      const arch = Object.values(srv.get('pos/eodArchive') || {})[0] || {};
      const kept = Object.values(arch.bills || {});
      check('and keeps the voided ones on record, marked', kept.length === all.length && kept.filter(b => b.voided).length === all.length - standing,
            kept.filter(b => b.voided).length + ' marked of ' + kept.length);
      check('a payment still waiting for the bank is carried over', !!srv.get('pos/unverified/' + pay.payId));
      check('and a voided one is not', !Object.values(srv.get('pos/unverified') || {}).some(c => /Table (4|7|9|14)\b/.test(c.reason)), JSON.stringify(srv.get('pos/unverified')));
      // The owner's list of closed days, open while it happens. The archive says how a payment
      // stood at closing and keeps saying it; what has happened to its bill since goes on top.
      const shown = () => O.evaluate(() => document.getElementById('upi-verify-history').innerText.replace(/\s+/g, ' '));
      const past = async (which) => { await O.evaluate((w) => window.uvhFilter(w), which); return shown(); };
      await O.evaluate(() => { document.getElementById('upi-verify-history').closest('details').open = true; });
      await quiet(500);
      check('it is among the closed day’s unverified payments', /Table 16/.test(await past('unverified')), await past('unverified'));
      await press(k);
      check('voided after closing, it stops waiting for the bank', srv.get('pos/unverified/' + pay.payId) === null);
      check('and leaves that list, which is on screen', !/Table 16/.test(await shown()), await shown());
      check('for the ignored ones, where it is called a voided bill', /Table 16 \(UPI\) ₹120 bill voided/.test(await past('ignored')), await past('ignored'));
      check('and the new day’s History is not given a bill with nothing in it', srv.get('pos/bills') === null, JSON.stringify(srv.get('pos/bills')));
    }

    check('no page threw', pageErrors.length === 0, pageErrors.slice(0, 4).join(' | '));
  } catch (e) {
    check('the suite ran to the end', false, (e && e.stack) || String(e));
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close();
    web.close();
    done();
  }
})();
