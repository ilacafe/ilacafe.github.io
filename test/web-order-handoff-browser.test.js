// A web order leaves the queue only once the kitchen has it.
//
// Reported from the counter, with a photo of the till: a web order for pizzas was
// accepted and never reached the chef. On the till was "The order was not accepted …
// check the connection and try again", over an empty list. There was nothing left to
// try again with.
//
// Accept took the order off the queue first and told the kitchen afterwards. The server
// took it off, and the connection dropped before the answer was back. The till cannot
// tell that from a request that never arrived — the SDK's error is the same — so it
// stopped there: no ticket, no bill, no row in the history, and a customer whose phone
// went on saying "received".
//
// So each case here drops the line, or the phone, at one of the steps, and then looks at
// the chef's SCREEN, at the books, and at whether anybody can still see the order. The
// till and the kitchen board are the real pages, on one database (test/shared-db.js).
// What the Firebase SDK itself does with a cut transaction is asked of the real thing in
// firebase-compat-browser.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');
const { ROOT, suite } = require('./helpers');
const { createServer } = require('./shared-db');

const { check, note, done } = suite('Web orders — one leaves the queue once the kitchen has it');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
                '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const web = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not here');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const VPA = 'ila.one@okaxis';
const MENU = {
  Pizza:  { 'Margherita': { price: 480, routing: 'chef' }, 'Al Funghi': { price: 560, routing: 'chef' } },
  Coffee: { 'Filter Coffee': { price: 120, routing: 'barista' } }
};
const HOLD = 'orders/active/webHold/', QUEUE = 'orders/pendingWeb/';
const isTicket = (w) => /^orders\/active\/(chef|barista)\//.test(w.path);

(async () => {
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + web.address().port;
  const PREBUILT = '/opt/pw-browsers/chromium';
  const browser = await chromium.launch(fs.existsSync(PREBUILT) ? { executablePath: PREBUILT } : {});
  const pageErrors = [];

  async function cafe() {
    const state = { refuse: null };               // a path the rules turn away, for a while
    const srv = createServer({
      users: { u1: { role: 'cashier', name: 'Counter' } }, menu: MENU,
      settings: { upiList: [VPA] }, pos: { cashDrawer: 1000, upiTotal: 0 }
    }, { rules: (_next, _prev, writes) => (state.refuse && writes.some(w => state.refuse.test(w.path))) ? 'refused (test)' : null });
    const open = [];

    async function page(name, file) {
      const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 393, height: 852 } });
      const pg = await ctx.newPage();
      pg.on('pageerror', e => pageErrors.push(name + ': ' + String(e.message || e).split('\n')[0]));
      await srv.attach(pg, name);
      await pg.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
      await pg.goto(base + '/' + file, { waitUntil: 'domcontentloaded' });
      open.push(ctx);
      return { page: pg, ctx, name };
    }
    async function till(name) {
      const t = await page(name, 'pos.html');
      await t.page.waitForFunction(() => window.currentStaff && window.currentStaff.role && Object.keys(window.itemPriceMap || {}).length, null, { timeout: 15000 });
      await t.page.evaluate(() => {
        window.__told = [];
        window.ilaToast = (m) => { window.__told.push(String(m)); };
        window.ilaTell = (a, b) => { window.__told.push(String(a) + ' — ' + (b || '')); return Promise.resolve(); };
        window.ilaAsk = () => Promise.resolve(true);
        const real = window.showToast;
        window.showToast = function (a, b) { window.__told.push(String(a) + ' — ' + (b || '')); return real.apply(this, arguments); };
        try { showToast = window.showToast; } catch (e) {}
      });
      t.told = async () => (await t.page.evaluate(() => window.__told.splice(0))).join(' ¦ ');
      t.press = (what, id) => t.page.evaluate(([w, i]) => window[w](i), [what, id]);      // answers when it is over
      t.start = (what, id) => t.page.evaluate(([w, i]) => { window.__over = window[w](i); }, [what, id]);
      t.over = () => t.page.evaluate(() => window.__over);
      t.cut = (list) => t.page.evaluate((l) => { window.__cutTxn = l; }, list);
      return t;
    }
    const board = async () => {
      const b = await page('chef', 'chef.html');
      b.shows = () => b.page.evaluate(() => [...document.querySelectorAll('.ticket-card')].map(c => c.innerText.replace(/\s+/g, ' ').trim()));
      return b;
    };

    // An order for pizzas and a coffee, confirmed by hand at the counter: the kind that
    // leaves something in every book, and a ticket on both boards.
    const place = async (n, over) => {
      const at = Date.now();
      const items = { 'Margherita': { qty: 1, price: 480 }, 'Al Funghi': { qty: 1, price: 560 }, 'Filter Coffee': { qty: 1, price: 120 } };
      srv.write('orders/track/tk' + n, { status: 'received', items, table: 'Order', createdAt: at });
      srv.write(QUEUE + 'o' + n, Object.assign({ orderType: 'Takeaway', tableOrAddress: 'Takeaway — Guest ' + n, items, total: 1160,
        gated: true, phone: '9990001111', upiId: VPA, trackId: 'tk' + n, billedAt: at - 60000, createdAt: at - 90000,
        manualPaid: { by: 'Priya', at: at - 5000, via: 'pos' } }, over || {}));
      await srv.settle();
      return 'o' + n;
    };
    const rows = (p, n) => Object.values(srv.get(p) || {}).filter(v => JSON.stringify(v).indexOf('Guest ' + n + '"') >= 0);
    const left = (n) => ({
      queue: srv.get(QUEUE + 'o' + n) ? 1 : 0, chef: rows('orders/active/chef', n).length, barista: rows('orders/active/barista', n).length,
      bills: rows('pos/bills', n).length, history: rows('orders/history', n).length, lines: rows('pos/ledgerEntries', n).length,
      hold: srv.get(HOLD + 'o' + n) ? 1 : 0, customer: srv.get('orders/track/tk' + n + '/status') });
    const settled = async () => { for (let i = 0; i < 3; i++) { await sleep(60); await srv.settle(); } };
    const close = async () => { for (const c of open) await c.close(); };
    return { srv, state, till, board, place, left, rows, settled, close };
  }
  const ONCE = JSON.stringify({ queue: 0, chef: 1, barista: 1, bills: 1, history: 1, lines: 1, hold: 0, customer: 'preparing' });
  const UNTOUCHED = JSON.stringify({ queue: 1, chef: 0, barista: 0, bills: 0, history: 0, lines: 0, hold: 0, customer: 'received' });

  try {
    // ================================================================ the line drops
    {
      const c = await cafe();
      const [A, chef] = await Promise.all([c.till('A'), c.board()]);
      const drops = [
        ['01', 'does not drop at all', []],
        ['02', 'drops as the order comes off the queue, and the answer is lost', [{ prefix: QUEUE, list: ['landed'] }]],
        ['03', 'drops as the order comes off the queue, before the server hears', [{ prefix: QUEUE, list: ['lost'] }]],
        ['04', 'drops as the till says it has the order, and the answer is lost', [{ prefix: HOLD, list: ['landed'] }]],
        ['05', 'drops as the till says it has the order, before the server hears', [{ prefix: HOLD, list: ['lost'] }]],
        ['06', 'drops twice, and again while the till finds out what happened', [{ prefix: QUEUE, list: ['lost', 'landed'] }, { prefix: HOLD, list: ['through', 'landed'] }]],
      ];
      for (const [n, when, cuts] of drops) {
        const id = await c.place(n);
        await A.cut(cuts);
        await A.press('acceptWebOrder', id);
        await c.settled();
        const now = c.left(n), said = await A.told();
        check('when the line ' + when + ', the order is in the kitchen and the books, once', JSON.stringify(now) === ONCE, JSON.stringify(now));
        check('  and nobody is told it was not accepted', !/not accepted/i.test(said), said || '(nothing said)');
        const unused = await A.page.evaluate(() => [].concat(window.__cutTxn || []).reduce((t, x) => t + x.list.length, 0));
        if (cuts.length) check('  (the line did drop)', unused === 0, unused + ' cut(s) never happened');
      }
      const shown = await chef.shows();                     // names are in capitals there
      check('and the chef’s screen has every one of them, pizzas and all',
            shown.length === drops.length && drops.every(d => shown.some(t => new RegExp('guest ' + d[0] + '.*1x margherita.*1x al funghi', 'i').test(t))), shown.join(' ¦ '));
      note('02 is the report: the order was off the queue, the till said it was not accepted, and the chef had nothing');

      // A table's order goes on the table instead of into the books.
      const id = await c.place('07', { orderType: 'Dine-in', tableOrAddress: 'Table 4', gated: false, upiId: null, manualPaid: null });
      await A.cut([{ prefix: QUEUE, list: ['landed'] }]);
      await A.press('acceptWebOrder', id);
      await c.settled();
      const t4 = c.srv.get('pos/activeTables/4') || {};
      check('a dine-in order cut off the same way is on its table once, and off the queue',
            t4.total === 1160 && t4.items && t4.items['Al Funghi'].qty === 1 && !c.srv.get(QUEUE + id), JSON.stringify(t4));
      await c.close();
    }

    // ================================================ in that order, and said out loud when slow
    {
      const c = await cafe();
      const A = await c.till('A');
      const id = await c.place('01'), other = await c.place('02');
      let release; const held = new Promise(r => { release = r; });
      c.srv.gate = async (req) => { if (req.op === 'write' && req.writes.some(isTicket)) await held; };
      const card = () => A.page.evaluate((ids) => ids.map(i => ['acc-', 'rej-'].map(k => { const b = document.getElementById(k + i); return b ? b.innerText.toLowerCase() + (b.disabled ? ' (off)' : '') : 'none'; }).join(', ')).join(' | '), [id, other]);

      await A.page.evaluate(() => window.openWebOrders());
      await A.page.click('#acc-' + id);
      await sleep(500);
      const early = c.left('01');
      check('until the server has the tickets, the order stays in the queue and out of the books',
            early.queue === 1 && early.bills + early.history + early.lines === 0, JSON.stringify(early));
      const busy = await card();
      check('its card says it is being accepted, and cannot be pressed again', /^accepting… \(off\), reject \(off\) \|/.test(busy), busy);
      check('and the next order can still be dealt with', / \| accept, reject$/.test(busy), busy);
      check('nothing is said about it straight away', (await A.told()) === '');
      await sleep(4200);
      const slow = await A.told();
      const up = () => A.page.evaluate(() => document.getElementById('notification-area').innerText.replace(/\s+/g, ' ').trim());
      const waiting = await up();
      check('after a few seconds the till says it is still going, and not to enter it again',
            /still accepting this order/i.test(waiting) && /do not enter the order again/i.test(waiting), slow || '(nothing said)');
      release(); c.srv.gate = null;
      await A.page.waitForFunction((i) => !(window._webActing || {})[i], id, { timeout: 5000 });
      await c.settled();
      const now = c.left('01');
      check('and once the server answers it finishes by itself', JSON.stringify(now) === ONCE, JSON.stringify(now));
      const end = await up();
      check('and says so, instead of that it is still going', /order accepted/i.test(end) && !/still accepting/i.test(end), end || '(nothing up)');

      const at = (f) => c.srv.log.findIndex(l => l.writes.some(f));
      const sent = at(isTicket), off = at(w => w.path === QUEUE + id && w.value === null), said = at(w => w.path === 'orders/track/tk01/status' && w.value === 'preparing');
      check('the kitchen was told first, and only then was the order taken off the queue', sent >= 0 && off > sent, 'tickets at ' + sent + ', off the queue at ' + off);
      check('and the customer’s record was there before the ticket was', said >= 0 && said < sent, 'record at ' + said + ', tickets at ' + sent);
      await c.close();
    }

    // ================================================== the phone dies, and another till finishes it
    for (const [n, when, gate, sentAlready] of [
      ['01', 'before the kitchen was told', (req) => req.op === 'write' && req.writes.some(isTicket), 0],
      ['02', 'after the kitchen was told', (req) => req.op === 'txn' && req.path.indexOf(QUEUE) === 0, 1],
    ]) {
      const c = await cafe();
      const A = await c.till('A');
      const id = await c.place(n);
      let reached; const stuck = new Promise(r => { reached = r; });
      c.srv.gate = async (req, client) => { if (client.name === 'A' && gate(req)) { reached(); await new Promise(() => {}); } };
      await A.start('acceptWebOrder', id);
      await stuck;
      await A.ctx.close(); c.srv.detach(A.page);
      const was = c.left(n);
      check('a phone that dies ' + when + ' leaves the order in the queue', was.queue === 1 && was.chef === sentAlready && was.bills === 0, JSON.stringify(was));
      const ticket = JSON.stringify(c.srv.get('orders/active/chef'));

      c.srv.now = () => Date.now() + 31000;                    // the hold has run out
      const B = await c.till('B');
      await B.press('acceptWebOrder', id);
      await c.settled();
      const now = c.left(n);
      check('  and another till can accept it: once in the kitchen, once in the books', JSON.stringify(now) === ONCE, JSON.stringify(now));
      if (sentAlready) check('  and the ticket the kitchen already had is not touched', JSON.stringify(c.srv.get('orders/active/chef')) === ticket);
      await c.close();
    }

    // ==================================================================== two tills
    {
      const c = await cafe();
      const [A, B] = await Promise.all([c.till('A'), c.till('B')]);
      const id = await c.place('01');
      let release, reached; const held = new Promise(r => { release = r; }), stuck = new Promise(r => { reached = r; });
      c.srv.gate = async (req, client) => { if (client.name === 'A' && req.op === 'write' && req.writes.some(isTicket)) { reached(); await held; } };
      await A.start('acceptWebOrder', id); await stuck;
      await B.start('acceptWebOrder', id);
      await sleep(1000);
      check('while one till is on an order, the other waits and sends nothing', !c.srv.log.some(l => l.by === 'B' && l.writes.some(isTicket)));
      await A.cut([{ prefix: QUEUE, list: ['landed'] }]);
      release(); c.srv.gate = null;
      await A.over(); await B.over(); await c.settled();
      const now = c.left('01'), told = await B.told();
      check('pressed on both, with one cut off as it takes the order: still once', JSON.stringify(now) === ONCE, JSON.stringify(now));
      check('and the other is told it has been dealt with', /already been dealt with/.test(told), told || '(nothing said)');
      await c.close();
    }
    // One goes quiet with its tickets on the way, another finishes, and then they arrive.
    {
      const c = await cafe();
      const A = await c.till('A');
      const id = await c.place('01');
      let release, reached; const held = new Promise(r => { release = r; }), stuck = new Promise(r => { reached = r; });
      c.srv.gate = async (req, client) => { if (client.name === 'A' && req.op === 'write' && req.writes.some(isTicket)) { reached(); await held; } };
      await A.start('acceptWebOrder', id); await stuck;
      c.srv.now = () => Date.now() + 31000;
      const B = await c.till('B');
      await B.press('acceptWebOrder', id); await c.settled();
      const first = c.left('01');
      release(); await A.over(); await c.settled();
      const now = c.left('01'), told = await A.told();
      check('a till gone too long is not waited for', JSON.stringify(first) === ONCE, JSON.stringify(first));
      check('and when its tickets turn up after all they are the same ones, not a second set', JSON.stringify(now) === ONCE, JSON.stringify(now));
      check('and it is told, and books nothing', /already been dealt with/.test(told), told || '(nothing said)');
      await c.close();
    }

    // ============================================================= turned away by the rules
    {
      const c = await cafe();
      const A = await c.till('A');
      const id = await c.place('01');
      c.state.refuse = /^orders\/active\/chef\//;
      await A.press('acceptWebOrder', id); await c.settled();
      let now = c.left('01'), said = await A.told();
      check('tickets the server will not take leave the order where it was', now.queue === 1 && now.chef + now.barista + now.bills + now.history + now.lines === 0 && now.hold === 0, JSON.stringify(now));
      check('and the till says it was not accepted, and to try again', /The order was not accepted/.test(said) && /try again/.test(said), said || '(nothing said)');

      c.state.refuse = /^orders\/pendingWeb\//;
      await A.press('acceptWebOrder', id); await c.settled();
      now = c.left('01'); said = await A.told();
      check('an order the kitchen has and the queue will not give up is not lost sight of', now.queue === 1 && now.chef === 1 && now.bills === 0, JSON.stringify(now));
      check('and the till says which half is done', /The kitchen has this order/.test(said) && /press Accept again/.test(said), said || '(nothing said)');
      const ticket = JSON.stringify(c.srv.get('orders/active'));

      c.state.refuse = null;
      await A.press('rejectWebOrder', id); await c.settled();
      said = await A.told();
      check('it cannot be rejected while the kitchen is making it', c.left('01').queue === 1 && c.srv.get('orders/track/tk01/status') === 'preparing' && /kitchen already has/.test(said), said || '(nothing said)');
      check('and that changes nothing in the kitchen', JSON.stringify(Object.assign(c.srv.get('orders/active'), { webHold: 0 })) === JSON.stringify(Object.assign(JSON.parse(ticket), { webHold: 0 })));
      await A.press('acceptWebOrder', id); await c.settled();
      now = c.left('01');
      check('and accepting it again finishes it, with no second ticket', JSON.stringify(now) === ONCE, JSON.stringify(now));
      await c.close();
    }

    // ==================================================================== rejecting
    {
      const c = await cafe();
      const A = await c.till('A');
      const paid = { ref: '412233445566', amount: 1160, at: Date.now(), payId: 'web_tk01', bankTag: 'axis 8020' };
      const id = await c.place('01', { payment: paid, manualPaid: null });
      await A.cut([{ prefix: QUEUE, list: ['landed'] }]);
      await A.press('rejectWebOrder', id); await c.settled();
      const now = c.left('01'), due = Object.values(c.srv.get('orders/refundsDue') || {}), said = await A.told();
      check('a paid order rejected as the line drops is one refund owed', due.length === 1 && due[0].amount === 1160 && due[0].ref === paid.ref, due.length + ' refund(s) due');
      check('and off the queue, in the history, and the customer is told', now.queue === 0 && now.history === 1 && now.hold === 0 && now.customer === 'rejected' && now.chef === 0, JSON.stringify(now));
      check('and the till does not say it failed', !/not rejected/.test(said), said || '(nothing said)');
      note('it was the customer’s money in the account, and no refund owed to anybody');
      await c.close();
    }

    // ============================================================ a question answered "no"
    {
      const c = await cafe();
      const A = await c.till('A');
      const unpaid = await c.place('01', { manualPaid: null });
      await A.press('acceptWebOrder', unpaid);
      await A.page.evaluate(() => { window.ilaAsk = () => Promise.resolve(false); });
      await A.press('rejectWebOrder', unpaid);
      await c.settled();
      const now = c.left('01');
      check('an order that may not be accepted yet, or that they keep, is not touched at all', JSON.stringify(now) === UNTOUCHED && !c.srv.log.some(l => l.by === 'A' && l.writes.some(w => w.path.indexOf('orders/active') === 0)), JSON.stringify(now));
      await c.close();
    }

    check('no page threw anything while any of that ran', pageErrors.length === 0, pageErrors.slice(0, 4).join(' | '));
  } finally {
    await browser.close();
    web.close();
  }

  done();
})().catch(e => { console.error(e); process.exit(1); });
