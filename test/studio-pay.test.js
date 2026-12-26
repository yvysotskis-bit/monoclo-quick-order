import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { call, makeApp, signMono, signedUrl } from './helpers.js';

const CLIENT = 'client-id-custom-1';
const pay = { monobankToken: 'MONOTOKEN' };
const brief = (over = {}) => ({
  item: 'tee', quantity: 1, color: 'Чорний', size: 'L', places: ['back', 'chest', 'left'], idea: 'Моє авто', name: 'Іван', phone: '0671234567', client_id: CLIENT, ...over,
});
const submit = async (app, over) => (await call(app, { url: signedUrl('/proxy/custom'), body: brief(over) })).json;
const payFor = (app, order_number, client_id = CLIENT) => call(app, { url: signedUrl('/proxy/custom/pay'), body: { order_number, client_id } });
const status = (app, n, client_id = CLIENT) => call(app, { method: 'GET', url: signedUrl('/proxy/custom/pay', { n, client_id }) });
const mono = (fetchFn) => fetchFn.calls.filter((c) => c.url.endsWith('/invoice/create'));

test('оплата заявки на сайті: лише повна сума з доплатою за місця, повторний натиск дає той самий рахунок', async () => {
  const { app, fetchFn, store } = makeApp({ cfg: pay });
  const o = await submit(app);
  assert.equal(o.payable, true);
  const r = await payFor(app, o.order_number);
  assert.equal(r.status, 200);
  assert.match(r.json.url, /^https:/);
  assert.equal(mono(fetchFn).length, 1);
  const inv = mono(fetchFn)[0].body;
  assert.equal(inv.amount, 165000);
  assert.equal(inv.redirectUrl, `https://store.test/pages/konstruktor?oplata=${o.order_number}`);
  assert.equal((await payFor(app, o.order_number)).json.url, r.json.url);
  assert.equal(mono(fetchFn).length, 1);

  assert.equal((await status(app, o.order_number)).json.paid, false);
  const raw = JSON.stringify({ invoiceId: store.paymentsForOrder(1)[0].invoice_id, status: 'success', finalAmount: 165000, modifiedDate: new Date().toISOString() });
  await call(app, { url: '/mono/webhook', rawBody: raw, headers: { 'x-sign': signMono(raw) } });
  assert.equal((await status(app, o.order_number)).json.paid, true);
  assert.deepEqual((await payFor(app, o.order_number)).json, { ok: true, paid: true });
  const events = Object.fromEntries(store.funnelSince('2000-01-01').map((e) => [e.event, e.n]));
  assert.equal(events.st_pay, 1);
  assert.equal(events.st_paid, 1);
});

test('оплата заявки: чужа заявка, гурт і вимкнений банк', async () => {
  const { app } = makeApp({ cfg: pay });
  const o = await submit(app);
  assert.equal((await payFor(app, o.order_number, 'client-id-other-9')).status, 404);
  assert.equal((await status(app, o.order_number, 'client-id-other-9')).status, 404);
  const bulk = await submit(app, { quantity: 10, phone: '0671234568', client_id: 'client-id-bulk-22' });
  assert.equal(bulk.payable, false);
  assert.equal((await payFor(app, bulk.order_number, 'client-id-bulk-22')).status, 409);

  const off = makeApp().app;
  assert.equal((await call(off, { method: 'GET', url: signedUrl('/proxy/studio') })).json.pay, false);
  const o2 = await submit(off);
  assert.equal(o2.payable, false);
  assert.equal((await payFor(off, o2.order_number)).status, 503);
});

test('збій банку не ламає заявку: клієнт бачить зрозумілий текст', async () => {
  const { app, fetchFn } = makeApp({ cfg: pay });
  const o = await submit(app);
  fetchFn.fail.monobank = true;
  const r = await payFor(app, o.order_number);
  assert.equal(r.status, 502);
  assert.match(r.json.message, /менеджера/);
});

test('дитяча футболка: лише спина й груди, без доплати за рукави', async () => {
  const { app, store } = makeApp();
  const o = await submit(app, { item: 'kids', places: ['back', 'chest', 'left', 'right'] });
  assert.equal(o.value, 950);
  assert.equal(store.getOrder(1).data.options.find((x) => x.name === 'Принт').value, 'Спина, Груди');
});

test('перепустка для видалення фону: підпис сходиться з /bg-key, ліміт на адресу', async () => {
  const { app } = makeApp();
  const jwk = (await call(app, { method: 'GET', url: '/bg-key' })).json;
  const ask = () => call(app, { url: signedUrl('/proxy/bg-token'), body: {} });
  const { token } = (await ask()).json;
  const [payload, sig] = token.split('.');
  assert.ok(crypto.verify(null, Buffer.from(payload), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url')));
  assert.ok(JSON.parse(Buffer.from(payload, 'base64url')).exp > 0);
  for (let i = 1; i < 20; i += 1) assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
  assert.equal((await call(app, { url: '/proxy/bg-token', body: {} })).status, 401);
});

test('події конструктора потрапляють у /funnel, невідомі ігноруються', async () => {
  const { app, fetchFn } = makeApp();
  const hit = (event) => call(app, { url: signedUrl('/proxy/event'), body: { event } });
  for (const e of ['st_open', 'st_open', 'st_open', 'st_open', 'st_photo', 'st_form', 'st_paid', 'st_text']) await hit(e);
  await call(app, {
    url: '/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: { message: { message_id: 5, chat: { id: -100500 }, from: { id: 1 }, text: '/funnel' } },
  });
  const text = fetchFn.tg('sendMessage').at(-1).body.text;
  assert.match(text, /Конструктор принта/);
  assert.match(text, /Побачили конструктор: <b>4<\/b>/);
  assert.match(text, /Оплатили на сайті: <b>0<\/b>/);
  assert.match(text, /губимо перед кроком «додали картинку»: 3/);
});
