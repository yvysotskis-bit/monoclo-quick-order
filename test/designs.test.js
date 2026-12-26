import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { call, makeApp, signedUrl } from './helpers.js';
import { createDesigns, PART_BYTES } from '../server/designs.js';

const CLIENT = 'client-id-design-1';
const png = (size) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(size - 8)]);
const jpg = (size = 500) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(size - 4)]);
const post = (app, p, body) => call(app, { url: signedUrl(p), body });

async function upload(app, files, over = {}) {
  const made = await post(app, '/proxy/design', {
    client_id: CLIENT, state: '{"v":1,"item":"tee"}', title: 'Футболка, чорний', lines: ['Спина: картинка <b>'],
    files: Object.entries(files).map(([key, b]) => ({ key, size: b.length })), ...over,
  });
  if (!made.json.ok) return made;
  let last;
  for (const [key, b] of Object.entries(files)) {
    for (let part = 0; part * PART_BYTES < b.length; part += 1) {
      last = await post(app, '/proxy/design/part', { id: made.json.id, client_id: CLIENT, key, part, data: b.subarray(part * PART_BYTES, (part + 1) * PART_BYTES).toString('base64') });
      if (!last.json.ok) return last;
    }
  }
  return { ...last, id: made.json.id };
}
const brief = (over = {}) => ({ item: 'tee', quantity: 2, color: 'Чорний', size: 'L', idea: 'Моя BMW', name: 'Іван', phone: '0671234567', client_id: CLIENT, ...over });
const settle = () => new Promise((r) => setTimeout(r, 30));

test('макет: великий оригінал доходить байт у байт, відкривається за посиланням і на сторінці менеджера', async () => {
  const { app } = makeApp();
  const original = png(PART_BYTES * 2 + 777);
  const r = await upload(app, { sheet: jpg(), o1: original });
  assert.equal(r.json.ready, true);
  assert.equal(r.json.url, `https://qo.test/d/${r.id}`);

  const opened = await call(app, { method: 'GET', url: signedUrl('/proxy/design', { id: r.id }) });
  assert.deepEqual(opened.json.state, { v: 1, item: 'tee' });
  assert.deepEqual(opened.json.files, ['sheet', 'o1']);
  const file = await call(app, { method: 'GET', url: signedUrl('/proxy/design/file', { id: r.id, f: 'o1' }) });
  assert.equal(file.headers['content-type'], 'image/png');
  assert.ok(original.equals(file.text));

  const page = await call(app, { method: 'GET', url: `/d/${r.id}` });
  assert.match(page.text, /Оригінал 1/);
  assert.doesNotMatch(page.text, /картинка <b>/);
  assert.equal((await call(app, { method: 'GET', url: `/d/${r.id}/o1` })).status, 200);
  assert.equal((await call(app, { method: 'GET', url: '/d/AAAAAAAAAAAA' })).status, 404);
  assert.equal((await call(app, { method: 'GET', url: `/proxy/design?id=${r.id}` })).status, 401);
});

test('макет: чужий браузер, не картинка, пропущена частина і завеликий файл не приймаються', async () => {
  const { app } = makeApp();
  const made = await post(app, '/proxy/design', { client_id: CLIENT, state: '{}', files: [{ key: 'o1', size: PART_BYTES + 5 }] });
  const part = (over) => post(app, '/proxy/design/part', { id: made.json.id, client_id: CLIENT, key: 'o1', part: 0, data: Buffer.alloc(PART_BYTES).toString('base64'), ...over });
  assert.equal((await part({ client_id: 'someone-else-01' })).status, 404);
  assert.equal((await part({ part: 1, data: Buffer.alloc(5).toString('base64') })).status, 409);
  assert.equal((await part({ data: 'AAAA' })).status, 422);
  assert.equal((await part({ key: '../x' })).status, 422);
  assert.equal((await part()).status, 200);
  assert.equal((await part({ part: 1, data: Buffer.alloc(5).toString('base64') })).status, 415);
  assert.equal((await call(app, { method: 'GET', url: `/d/${made.json.id}` })).status, 404);
  assert.equal((await post(app, '/proxy/design', { client_id: CLIENT, state: '{}', files: [{ key: 'o1', size: 21 * 1024 * 1024 }] })).status, 413);
  assert.equal((await post(app, '/proxy/design', { client_id: CLIENT, state: 'x', files: [{ key: 'o1', size: 10 }] })).status, 422);
});

test('SVG віддається лише як файл для завантаження', async () => {
  const { app } = makeApp();
  const r = await upload(app, { sheet: jpg(), o1: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>') });
  const f = await call(app, { method: 'GET', url: `/d/${r.id}/o1` });
  assert.equal(f.headers['content-type'], 'application/octet-stream');
  assert.match(f.headers['content-disposition'], /^attachment/);
});

test('заявка з макетом: доплата в сумі, посилання в Telegram і KeyCRM, оригінал документом', async () => {
  const { app, fetchFn, store } = makeApp({ cfg: { keycrmToken: 'k' } });
  const { id } = await upload(app, { sheet: jpg(), o1: png(900), c1: png(800) });
  const r = await post(app, '/proxy/custom', brief({ design: id, places: ['back', 'left', 'right', 'chest', 'hack'] }));
  assert.equal(r.json.value, (1450 + 400) * 2);
  await settle();
  const text = fetchFn.tg('sendMessage')[0].body.text;
  assert.match(text, /3[\s ]700/);
  assert.match(text, /Принт: Спина, Груди, Лівий рукав, Правий рукав/);
  assert.match(text, /Доплата за місця друку: 400 ₴/);
  assert.ok(text.includes(`https://qo.test/d/${id}`));
  assert.equal(fetchFn.calls.filter((c) => c.url.endsWith('/sendPhoto')).length, 1);
  const docs = fetchFn.calls.filter((c) => c.url.endsWith('/sendDocument'));
  assert.equal(docs.length, 1);
  assert.equal(docs[0].body.get('document').size, 900);
  const crm = fetchFn.crm().find((c) => c.url.endsWith('/order'));
  assert.equal(crm.body.products[0].price, 1850);
  assert.ok(crm.body.manager_comment.includes(`/d/${id}`));
  assert.equal(store.getDesign(id).kind, 'order');
});

test('два місця без доплати; постер і чужий макет не впливають на ціну', async () => {
  const { app, fetchFn } = makeApp();
  const two = await post(app, '/proxy/custom', brief({ quantity: 1, places: ['back', 'chest'], design: 'AAAAAAAAAAAA' }));
  assert.equal(two.json.value, 1450);
  assert.doesNotMatch(fetchFn.tg('sendMessage')[0].body.text, /Макет і файли|Доплата/);
  const poster = await post(app, '/proxy/custom', brief({ quantity: 1, item: 'a3', places: ['back', 'chest', 'left'], phone: '0501112233', client_id: 'client-id-design-2' }));
  assert.equal(poster.json.value, 1350);
});

test('другий макет з того самого телефону за хвилину - окрема заявка, повтор того самого - ні', async () => {
  const { app } = makeApp();
  const one = await post(app, '/proxy/custom', brief({ design: 'AAAAAAAAAAAA', client_id: 'client-id-design-a' }));
  const again = await post(app, '/proxy/custom', brief({ design: 'AAAAAAAAAAAA', client_id: 'client-id-design-b' }));
  const two = await post(app, '/proxy/custom', brief({ design: 'BBBBBBBBBBBB', client_id: 'client-id-design-c' }));
  assert.equal(again.json.order_number, one.json.order_number);
  assert.notEqual(two.json.order_number, one.json.order_number);
});

test('прибирання: прострочені макети зникають, замовлені лишаються, а коли місця немає, йдуть найстаріші посилання', async () => {
  const { app, store, now, config } = makeApp();
  const a = await upload(app, { sheet: jpg() });
  const b = await upload(app, { sheet: jpg() });
  await post(app, '/proxy/custom', brief({ design: b.id }));
  let t = now().getTime();
  const designs = createDesigns({ store, dir: config.designsDir, now: () => new Date(t), maxTotalBytes: 900 });
  assert.equal(designs.prune(300), true);
  assert.equal(store.getDesign(a.id), null);
  assert.equal(fs.existsSync(path.join(config.designsDir, a.id)), false);
  assert.ok(store.getDesign(b.id));
  assert.equal(designs.prune(500), false);
  t += 121 * 24 * 3600e3;
  designs.prune();
  assert.equal(store.getDesign(b.id), null);
});

test('файл для друку: робить лише менеджер з ключем, хаб отримує цілий набір, у KeyCRM номер макета в назві', async () => {
  const { app, fetchFn } = makeApp({ cfg: { keycrmToken: 'k' } });
  const r = await upload(app, { sheet: jpg(), o1: png(400) });
  const sent = await post(app, '/proxy/custom', brief({ design: r.id, places: ['back'], quantity: 1 }));
  assert.equal(sent.json.ok, true);
  await settle();
  const crm = JSON.stringify(fetchFn.crm().find((c) => c.url.endsWith('/order')).body);
  assert.match(crm, new RegExp(`Індивідуальний Принт Monoclo · Футболка - макет ${r.id}`));
  const key = new RegExp(`/d/${r.id}\\?k=([\\w-]{24})`).exec(crm)[1];

  // сторінка без ключа (її бачить і друг клієнта) кнопки не має
  assert.doesNotMatch((await call(app, { method: 'GET', url: `/d/${r.id}` })).text, /Зробити файл/);
  const page = await call(app, { method: 'GET', url: `/d/${r.id}?k=${key}` });
  assert.match(page.text, new RegExp(`/pages/konstruktor\\?maket=${r.id}#druk=${key}`));
  assert.equal((await call(app, { method: 'GET', url: `/d/${r.id}/print.json` })).status, 404);

  const make = async (print, k = key) => {
    const files = { p0: jpg(300), p1: print };
    let last = await post(app, '/proxy/design/print', { id: r.id, k, files: Object.entries(files).map(([f, b]) => ({ key: f, size: b.length, name: 'спина-29x19cm', label: 'Спина, 29×19 см' })) });
    if (!last.json.ok) return last;
    for (const [f, b] of Object.entries(files)) {
      for (let part = 0; part * PART_BYTES < b.length; part += 1) last = await post(app, '/proxy/design/print/part', { id: r.id, k, key: f, part, data: b.subarray(part * PART_BYTES, (part + 1) * PART_BYTES).toString('base64') });
    }
    return last;
  };
  assert.equal((await make(png(500), 'x'.repeat(24))).status, 404, 'без ключа не можна');
  const first = png(PART_BYTES + 100);
  assert.equal((await make(first)).json.ready, true);
  const info = (await call(app, { method: 'GET', url: `/d/${r.id}/print.json` })).json;
  assert.deepEqual(info.files, [{ key: 'p1', name: 'спина-29x19cm', label: 'Спина, 29×19 см', note: '', size: first.length }]);
  assert.ok(first.equals((await call(app, { method: 'GET', url: `/d/${r.id}/p1` })).text));

  // поки нова версія доходить, віддаємо стару; JPG замість PNG не приймаємо
  await post(app, '/proxy/design/print', { id: r.id, k: key, files: [{ key: 'p0', size: 300 }, { key: 'p1', size: 600 }] });
  assert.ok(first.equals((await call(app, { method: 'GET', url: `/d/${r.id}/p1` })).text));
  assert.equal((await post(app, '/proxy/design/print/part', { id: r.id, k: key, key: 'p1', part: 0, data: jpg(600).toString('base64') })).status, 415);
  const second = png(700);
  await make(second);
  const info2 = (await call(app, { method: 'GET', url: `/d/${r.id}/print.json` })).json;
  assert.ok(info2.at > info.at);
  assert.ok(second.equals((await call(app, { method: 'GET', url: `/d/${r.id}/p1` })).text));
  assert.deepEqual((await call(app, { method: 'GET', url: signedUrl('/proxy/design', { id: r.id }) })).json.files, ['sheet', 'o1'], 'клієнту файли друку не показуємо');
});
