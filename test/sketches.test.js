import test from 'node:test';
import assert from 'node:assert/strict';
import { call, makeApp, signMono, signedUrl } from './helpers.js';

const CLIENT = 'client-id-custom-1';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const brief = (over = {}) => ({ item: 'tee', quantity: 1, color: 'Чорний', size: 'L', places: ['back'], idea: 'Моє авто', name: 'Іван', phone: '0671234567', client_id: CLIENT, ...over });

async function setup({ cfg = { monobankToken: 'MONOTOKEN' }, over } = {}) {
  const ctx = makeApp({ cfg });
  const order = (await call(ctx.app, { url: signedUrl('/proxy/custom'), body: brief(over) })).json;
  let n = 900;
  ctx.send = (message) => call(ctx.app, {
    url: '/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: { message: { message_id: ++n, chat: { id: -100500 }, from: { id: 1, first_name: 'Оля' }, reply_to_message: { message_id: ctx.store.getOrder(1).tg_message_id }, photo: [{ file_id: 'small' }, { file_id: 'big' }], ...message } },
  });
  ctx.said = () => ctx.fetchFn.sentMessages.at(-1).text;
  ctx.token = () => ctx.store.getSketch(1)?.token;
  ctx.view = (t = ctx.token()) => call(ctx.app, { method: 'GET', url: signedUrl('/proxy/sketch', { t }) });
  ctx.answer = (body) => call(ctx.app, { url: signedUrl('/proxy/sketch'), body: { t: ctx.token(), v: 1, ...body } });
  ctx.pay = () => call(ctx.app, { url: signedUrl('/proxy/sketch/pay'), body: { t: ctx.token() } });
  return { ...ctx, order };
}

test('ескіз: картинка у відповідь на картку, погодження, оплата', async () => {
  const c = await setup();
  await c.send({ caption: 'Прибрали номерний знак' });
  assert.match(c.said(), new RegExp(`https://store\\.test/pages/konstruktor\\?eskiz=${c.token()}`));
  const v = (await c.view()).json;
  assert.equal(v.state, 'wait');
  assert.equal(v.files, 1);
  assert.equal(v.note, 'Прибрали номерний знак');
  assert.equal(v.left, 1450);
  assert.deepEqual(v.items.map((i) => [i.options[0].value, i.quantity]), [['Футболка', 1]]);
  assert.ok(!JSON.stringify(v).includes('Іван') && !JSON.stringify(v).includes('671234567'));

  assert.equal((await c.pay()).status, 409); // без «Друкуйте» грошей не беремо
  assert.equal((await c.answer({ act: 'ok' })).json.state, 'ok');
  assert.match(c.said(), /погодив ескіз/);
  const notices = c.fetchFn.sentMessages.length;
  await c.answer({ act: 'ok' });
  assert.equal(c.fetchFn.sentMessages.length, notices); // повторний натиск групу не турбує

  const r = await c.pay();
  assert.match(r.json.url, /^https:/);
  assert.equal(c.fetchFn.mono()[0].body.amount, 145000);
  assert.equal(c.fetchFn.mono()[0].body.redirectUrl, `https://store.test/pages/konstruktor?eskiz=${c.token()}&oplata=1`);
  const raw = JSON.stringify({ invoiceId: c.store.paymentsForOrder(1)[0].invoice_id, status: 'success', finalAmount: 145000, modifiedDate: new Date().toISOString() });
  await call(c.app, { url: '/mono/webhook', rawBody: raw, headers: { 'x-sign': signMono(raw) } });
  assert.equal((await c.view()).json.paid, true);
  assert.equal((await c.answer({ act: 'fix', text: 'Більше авто' })).status, 409); // оплачене вже могло піти в друк
});

test('ескіз: правка, новий варіант за тим самим посиланням, відповідь на старий варіант не проходить', async () => {
  const c = await setup();
  await c.send();
  const token = c.token();
  assert.equal((await c.answer({ act: 'fix', text: ' ' })).status, 422);
  await c.answer({ act: 'fix', text: 'Зробіть <b>напис</b> більшим' });
  assert.match(c.said(), /напис/);
  assert.ok(!c.said().includes('<b>'));
  await c.send({ photo: [{ file_id: 'v2' }] });
  assert.equal(c.token(), token);
  assert.equal((await c.view()).json.v, 2);
  assert.equal((await c.view()).json.state, 'wait');
  assert.equal((await c.answer({ act: 'ok', v: 1 })).status, 409);
  assert.equal((await c.answer({ act: 'ok', v: 2 })).status, 200);
});

test('ескіз: підпис числом міняє суму заявки, гурт із названою сумою можна оплатити', async () => {
  const c = await setup({ over: { quantity: 10 } });
  await c.send();
  assert.equal((await c.view()).json.payable, false);
  await c.send({ caption: '12 500' });
  const v = (await c.view()).json;
  assert.equal(v.left, 12500);
  assert.equal(v.payable, true);
  assert.equal(v.note, '');
  await c.answer({ act: 'ok', v: 2 });
  await c.pay();
  assert.equal(c.fetchFn.mono()[0].body.amount, 1250000);
});

test('ескіз: альбом це один варіант, чужі картинки й неповні коди ігноруються', async () => {
  const c = await setup();
  await c.send({ reply_to_message: undefined });
  await c.send({ reply_to_message: { message_id: 1 } });
  await c.send({ from: { id: 9, is_bot: true } });
  assert.equal(c.token(), undefined);
  const before = c.fetchFn.sentMessages.length;
  await c.send({ media_group_id: 'g', photo: [{ file_id: 'a' }] });
  await c.send({ media_group_id: 'g', photo: [{ file_id: 'b' }] });
  assert.equal(c.fetchFn.sentMessages.length, before + 1);
  assert.equal((await c.view()).json.files, 2);
  assert.equal((await c.view('x'.repeat(20))).status, 404);
  assert.equal((await c.view('')).status, 404);
  c.store.setStatus(1, 'cancelled', 'x', Date.now());
  assert.equal((await c.view()).status, 410);
});

test('ескіз: картинку віддає сервер, адреса Telegram з токеном назовні не виходить', async () => {
  const c = await setup();
  await c.send();
  const file = (f) => call(c.app, { method: 'GET', url: signedUrl('/proxy/sketch/file', { t: c.token(), f }) });
  c.fetchFn.files.big = PNG;
  const ok = await file('0');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.deepEqual(ok.text, PNG);
  assert.equal((await file('1')).status, 404);
  c.fetchFn.files = {};
  const bad = await file('0');
  assert.equal(bad.status, 502);
  assert.ok(!bad.text.includes('TOKEN123'));
});

test('кілька речей в одній заявці: сума, доплата за місця для кожної, усі товари в KeyCRM і в картці', async () => {
  const c = await setup({ cfg: { monobankToken: 'M', keycrmToken: 'K' }, over: {
    places: ['back', 'chest', 'left'],
    more: [{ item: 'hoodie', size: 'M', color: 'Білий', quantity: 2 }, { item: 'kids', size: '7 років', color: 'Чорний' }],
  } });
  // футболка 1450+200, худі 2×(2450+200), дитяча 950: рукави на ній не друкуємо
  assert.equal(c.order.value, 1650 + 5300 + 950);
  assert.equal(c.order.payable, true);
  const products = c.fetchFn.crm().find((x) => x.body?.products).body.products;
  assert.deepEqual(products.map((p) => [p.price, p.quantity]), [[1650, 1], [2650, 2], [950, 1]]);
  const card = c.fetchFn.sentMessages[0].text;
  assert.match(card, /Худі/);
  assert.match(card, /7\s900/);
});

test('кілька речей: разом 10 і більше це гурт, невідомий виріб відхиляється', async () => {
  const c = await setup({ over: { quantity: 5, more: [{ item: 'hoodie', size: 'M', quantity: 5 }] } });
  assert.equal(c.order.payable, false);
  const bad = await call(c.app, { url: signedUrl('/proxy/custom'), body: brief({ more: [{ item: 'constructor' }] }) });
  assert.equal(bad.status, 422);
});
