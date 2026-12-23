// An accepted order has to reach the board that makes it.
//
// Found while looking for a web order that never reached the chef. It is not what lost
// that one (web-order-handoff-browser is), and as far as anyone knows it has lost none:
// every pizza on the menu had a plain name.
//
// But dispatchToKitchen cut every line's name at the first bracket before looking up
// its station, because options are written in brackets — "Latte (Very sweet)". A
// menu item with brackets of its own, "Margherita (Veg)", would have been looked up as
// "Margherita", not been on the menu under that name, and fallen through to the
// default, which is the barista. Silently, at every step: the price is looked up by
// the whole name and is right, so the till has nothing to warn about, and the
// customer's phone says the order is being made. One rename in Admin was all it needed.
//
// So this drives the real menu map, the real price lookup and the real dispatch
// together, and asks which board the ticket was WRITTEN to.

const { readPage, extractFunction, buildModule, suite } = require('./helpers');

const { check, note, done } = suite('Kitchen routing — a ticket reaches the board that makes it');

const pos = readPage('pos.html');
const PIZZA_KEYS = ['margherita', 'funghi', 'burrata', 'pizza', 'quattro'];

let writes = [];
const mkRef = (p) => {
  const w = (op) => (v) => { writes.push({ op, path: p, value: v }); return mkRef(p + '/-N1'); };
  return { push: w('push'), set: w('set'), update: w('update') };
};
const win = { etaModel: { pizzaKeys: PIZZA_KEYS } };
const till = buildModule(
  ['buildMenuMaps', 'menuPriceFor', 'stationFor', 'dispatchToKitchen'].map(n => extractFunction(pos, n)),
  { window: win, db: { ref: mkRef }, firebase: { database: { ServerValue: { TIMESTAMP: 1 } } },
    serverNow: () => 1, Object, Array, String, Date, Math, parseFloat, parseInt },
  ['buildMenuMaps', 'menuPriceFor', 'stationFor', 'dispatchToKitchen']);

// The other page that reads a line's station: the customer's, for the wait it quotes.
const custWin = {};
const app = buildModule([extractFunction(readPage('index.html'), 'custRouteFor')],
                        { window: custWin, String }, ['custRouteFor']);

const MENU = {
  'Pizza': {
    'Margherita (Veg)':                { price: 480, routing: 'chef' },
    'Quattro Formaggi (Contains Nuts)':{ price: 640, routing: 'chef' },
    'Al Funghi':                       { price: 560, routing: 'chef' },
    'Pizza (Half & Half)':             { hasSizes: true, priceReg: 520, priceLrg: 720, routing: 'chef' },
    'Dessert Pizza':                   { price: 390, routing: 'barista' },     // Admin says so
  },
  'Kitchen': { 'Garlic Bread': { price: 260, routing: 'chef' } },
  'Coffee':  { 'Latte': { hasSizes: true, priceReg: 250, priceLrg: 320, routing: 'barista' },
               'Cold Brew (Vanilla)': { price: 260, routing: 'barista' } },
};
till.buildMenuMaps(MENU);
custWin.custRouting = win.itemRoutingMap;

// What each board was sent, for one accepted order.
function boards(items) {
  writes = [];
  till.dispatchToKitchen(items, 'Ready in ~20 min', '', 'Web App', 'tk1');
  const got = { chef: null, barista: null, track: null };
  writes.forEach(w => {
    // Both boards' tickets are one write, one key each.
    if (w.path === 'orders/active') Object.keys(w.value).forEach(k => { got[k.split('/')[0]] = Object.keys(w.value[k].items); });
    if (w.path === 'orders/track/tk1') got.track = w.value;
  });
  return got;
}
const line = (qty, price, over) => Object.assign({ qty, price }, over || {});
const say = (b) => 'chef ' + JSON.stringify(b.chef) + ', barista ' + JSON.stringify(b.barista);

// ---------------------------------------------------------------- brackets of its own
{
  const b = boards({ 'Margherita (Veg)': line(1, 480), 'Quattro Formaggi (Contains Nuts)': line(2, 640) });
  check('a web order of pizzas with brackets in their names goes to the chef',
        !!b.chef && b.chef.length === 2, say(b));
  check('and none of it to the barista', b.barista === null, say(b));
  check('and it was priced without a murmur, which is why nobody was warned',
        till.menuPriceFor('Margherita (Veg)') === 480 &&
        till.menuPriceFor('Quattro Formaggi (Contains Nuts)') === 640);
  const plain = boards({ 'Al Funghi': line(1, 560) });
  check('a pizza with a plain name still does', !!plain.chef && plain.barista === null, say(plain));
}

// ---------------------------------------------------------------- everything a name can carry
{
  const lands = (name, want, over) => {
    const b = boards({ [name]: line(1, 100, over) });
    check(name + ' → ' + want, !!b[want] && b[want === 'chef' ? 'barista' : 'chef'] === null, say(b));
  };
  lands('Pizza (Half & Half) (Large)', 'chef');
  lands('Latte (Regular)', 'barista');
  lands('Latte (Large) (Very sweet)', 'barista');
  lands('Cold Brew (Vanilla) (No sweetness)', 'barista');
  note('and on the till, where an add-on goes into the same brackets:');
  lands('Garlic Bread (Extra Cheese)', 'chef');
  lands('Margherita (Veg) (Extra Cheese, Olives)', 'chef', { base: 'Margherita (Veg)' });
  lands('Garlic Bread (Dip (Spicy))', 'chef');
  lands('Margherita (Veg) (Dip (Spicy))', 'chef', { base: 'Margherita (Veg)' });
}

// ---------------------------------------------------------------- a mixed order is split, once
{
  const b = boards({ 'Margherita (Veg)': line(1, 480), 'Latte (Large) (Less sweet)': line(1, 320) });
  check('pizza and coffee in one order go one to each board',
        JSON.stringify(b.chef) === '["Margherita (Veg)"]' &&
        JSON.stringify(b.barista) === '["Latte (Large) (Less sweet)"]', say(b));
  check('and the customer’s order waits for both of them',
        !!b.track && b.track.stations === 2, JSON.stringify(b.track && b.track.stations));
}

// ---------------------------------------------------------------- a void follows its order
{
  // removeTableItem sends the cancelled line with no base and a quantity in words.
  const b = boards({ 'Margherita (Veg)': { price: 0, qty: '❌ -1' } });
  check('cancelling a pizza tells the board that is making it',
        !!b.chef && b.barista === null, say(b));
}

// ---------------------------------------------------------------- not on the menu
{
  const b = boards({ 'Margherita Classic': line(1, 480), 'Old Lemonade': line(1, 150) });
  check('a pizza renamed since it was ordered still goes to the oven',
        JSON.stringify(b.chef) === '["Margherita Classic"]', say(b));
  check('and anything else unknown goes where it always has',
        JSON.stringify(b.barista) === '["Old Lemonade"]', say(b));
  check('what Admin says about an item on the menu is not second-guessed',
        till.stationFor('Dessert Pizza') === 'barista');

  // An order must not be refused, or half sent, because the wait estimate's settings
  // are missing.
  const keep = win.etaModel;
  for (const [label, m] of [['no model', undefined], ['a model with no pizza list', {}],
                            ['a pizza list that is not a list', { pizzaKeys: { 1: 'pizza' } }]]) {
    win.etaModel = m;
    let sent = null;
    try { sent = boards({ 'Margherita (Veg)': line(1, 480), 'Something Gone': line(1, 90) }); } catch (e) { sent = null; }
    check('with ' + label + ' the ticket still goes out',
          !!sent && !!sent.chef && !!sent.barista, sent ? say(sent) : 'dispatch threw');
  }
  win.etaModel = keep;
}

// ---------------------------------------------------------------- one answer, not three
//
// The price, the wait the customer is quoted and the board the ticket lands on are
// three lookups of one name. They disagreed, and that is the only reason the order
// could look right everywhere and be in the wrong place.
{
  const names = [];
  for (const cat in MENU) for (const item in MENU[cat]) {
    const own = MENU[cat][item].hasSizes ? [item + ' (Regular)', item + ' (Large)'] : [item];
    own.forEach(n => ['', ' (Medium sweet)'].forEach(opt => names.push([n + opt, MENU[cat][item].routing])));
  }
  const wrong = names.filter(([n, want]) => till.stationFor(n) !== want);
  check('every line the ordering page can send goes to the station Admin set', wrong.length === 0,
        wrong.map(w => w[0]).join(' | '));
  const unpriced = names.filter(([n]) => till.menuPriceFor(n) === null);
  check('and the till can price every one of them', unpriced.length === 0, unpriced.map(w => w[0]).join(' | '));
  const split = names.filter(([n]) => till.stationFor(n) !== app.custRouteFor(n));
  check('and the customer’s wait was worked out for the same station', split.length === 0,
        split.map(w => w[0]).join(' | '));
  note(names.length + ' lines, from one menu');
}

done();
