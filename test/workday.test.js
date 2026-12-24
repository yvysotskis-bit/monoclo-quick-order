import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrderMessage, buildShippedText, buildTtnMessage } from '../server/message.js';
import { buildAbReport, buildDailyDigest, buildFunnelReport } from '../server/report.js';
import { buildDigestWidget } from '../server/widget.js';
import { NP, call, goodBody, makeApp, signMono, signedUrl, submit } from './helpers.js';

const headers = { 'x-telegram-bot-api-secret-token': 'hook-secret' };
const say = (app, text) => call(app, {
  url: '/telegram/webhook', headers,
  body: { message: { message_id: 7, chat: { id: -100500 }, from: { id: 55, first_name: 'Оля' }, text } },
});
const texts = (fetchFn) => fetchFn.tg('sendMessage').map((c) => c.body.text);
const card = { orderNumber: '1', when: 'now', productTitle: 'Худі', options: [{ name: 'Розмір', value: 'L' }], quantity: 1, totalCents: 189900, currency: 'UAH', name: 'А', phone: '+380661234567' };

test('привітання: нічне замовлення і постійний клієнт мають свої слова', () => {
  assert.doesNotMatch(buildOrderMessage(card), /Раді бачити|поза робочим часом\./);
  assert.match(buildOrderMessage({ ...card, afterHours: true }), /<code>[^<]*надійшло поза робочим часом/);
  const repeat = buildOrderMessage({ ...card, repeat: { count: 2, lastSize: 'M' } });
  assert.match(repeat, /🔁 Постійний клієнт: замовлення №3 · минулого разу розмір M/);
  assert.match(repeat, /<code>[^<]*Раді бачити вас знову/);
});

test('друге замовлення з того самого номера позначається в картці; спам не рахується', async () => {
  const { app, fetchFn, store, now } = makeApp();
  await submit(app, goodBody());
  now.advance(11 * 60_000);
  await submit(app, goodBody({ client_id: 'c-2' }));
  const cards = texts(fetchFn).filter((t) => /Швидке замовлення/.test(t));
  assert.equal(cards.length, 2);
  assert.doesNotMatch(cards[0], /Постійний клієнт/);
  assert.match(cards[1], /Постійний клієнт: замовлення №2/);
  store.setStatus(1, 'spam', 'x', 1);
  store.setStatus(2, 'spam', 'x', 1);
  assert.equal(store.customerHistory(store.getOrder(2).data.phone, 99).length, 0);
});

test('після створення ТТН є готовий текст клієнту з номером і сумою до сплати', () => {
  const text = buildTtnMessage({ orderNumber: '1', number: '20450000000001', codUah: 1699, costUah: 1899, tracked: true });
  assert.match(text, /<code>[^<]*20450000000001[^<]*До сплати при отриманні: 1\s?699/);
  assert.doesNotMatch(buildShippedText({ number: '1', codUah: 0 }), /До сплати/);
  // ТТН без післяплати з неоплаченим залишком: суму в тексті клієнту не називаємо
  assert.doesNotMatch(buildTtnMessage({ orderNumber: '1', number: '2', codUah: 500, costUah: 1899, tracked: true, unpaidUah: 500 }).split('<code>')[2], /До сплати/);
});

test('посилку отримано: одне повідомлення з проханням про відгук', async () => {
  const cfg = { monobankToken: 'M', novaPoshtaApiKey: 'npkey', keycrmToken: 'crm', publicUrl: 'https://qo.test' };
  const city = { ref: NP.city, name: 'Чернівці', present: 'м. Чернівці', area: 'Чернівецька' };
  const { app, fetchFn, now, store } = makeApp({ cfg });
  await submit(app, goodBody({ surname: 'Петренко', delivery: { method: 'warehouse', city, point: { ref: NP.branch, number: '3', name: 'Відділення №3' } } }));
  const press = (data) => call(app, { url: '/telegram/webhook', headers, body: { callback_query: { id: 'cb', data, from: { id: 55, first_name: 'Оля' }, message: { message_id: 101, chat: { id: -100500 }, text: 'T', entities: [] } } } });
  await press('pay:full');
  const raw = JSON.stringify({ invoiceId: 'inv-1', status: 'success', amount: 178000 });
  await call(app, { url: '/mono/webhook', rawBody: raw, headers: { 'x-sign': signMono(raw) } });
  await press('ttn:1');
  const ttn = store.getOrder(1).ttn_number;
  const asks = () => texts(fetchFn).filter((t) => /Прохання про відгук/.test(t));
  now.advance(31 * 60_000);
  fetchFn.npTrack[ttn] = { StatusCode: '7' };
  await app.tick();
  assert.equal(asks().length, 0);
  now.advance(31 * 60_000);
  fetchFn.npTrack[ttn] = { StatusCode: '9' };
  await app.tick();
  now.advance(31 * 60_000);
  await app.tick();
  assert.equal(asks().length, 1);
  assert.match(asks()[0], /отримано \(Олена Петренко\)|отримано/);
});

test('ранкове зведення: раз на день у своєму вікні, не ввечері', async () => {
  // 05.10.2025 12:00Z = 15:00 Київ: вікно 9-13 уже минуло
  const { app, fetchFn, now } = makeApp({ at: '2025-10-05T12:00:00Z' });
  await submit(app, goodBody());
  await app.tick();
  const digests = () => texts(fetchFn).filter((t) => /Зведення на/.test(t));
  assert.equal(digests().length, 0);
  now.advance(19 * 3600e3); // 10:00 наступного дня
  await app.tick();
  await app.tick();
  assert.equal(digests().length, 1);
  assert.match(digests()[0], /За останню добу: <b>1<\/b> замовлення/);
  assert.match(digests()[0], /Без відповіді: <b>1<\/b>/);
  now.advance(24 * 3600e3);
  await app.tick();
  assert.equal(digests().length, 2);
});

test('зведення вимикається DIGEST_ENABLED=false; порожній день', async () => {
  const { app, fetchFn } = makeApp({ at: '2025-10-06T07:00:00Z', cfg: { digestEnabled: false } });
  await app.tick();
  assert.equal(texts(fetchFn).filter((t) => /Зведення на/.test(t)).length, 0);
  assert.match(buildDailyDigest({ orders: [], counts: { unanswered: 0, awaitingPayment: 0, paidNoTtn: 0, atBranch: 0, storageSoon: 0 }, dayLabel: '06.10' }), /Усе опрацьовано/);
});

test('команди менеджера: /digest, /ab, /funnel; чужий чат і звичайний текст ігноруються', async () => {
  const { app, fetchFn } = makeApp();
  await say(app, '/digest');
  await say(app, '/ab@quick_orderino_bot');
  await say(app, '/funnel 30');
  const out = texts(fetchFn);
  assert.equal(out.length, 3);
  assert.match(out[0], /Зведення на/);
  assert.match(out[1], /Текст кнопки/);
  assert.match(out[2], /Воронка форми за 30 днів/);
  await say(app, 'просто текст');
  await call(app, { url: '/telegram/webhook', headers, body: { message: { message_id: 8, chat: { id: 999 }, from: { id: 1 }, text: '/digest' } } });
  assert.equal(texts(fetchFn).length, 3);
});

test('воронка: /proxy/event рахує лише відомі події, потрібен підпис проксі', async () => {
  const { app, store } = makeApp();
  const hit = (event, url = signedUrl('/proxy/event')) => call(app, { url, body: { event } });
  for (const e of ['open', 'open', 'step2', 'close_contacts', 'hack<script>', '']) assert.equal((await hit(e)).status, 200);
  const rows = Object.fromEntries(store.funnelSince('2000-01-01').map((r) => [r.event, r.n]));
  assert.deepEqual(rows, { open: 2, step2: 1, close_contacts: 1 });
  assert.equal((await hit('open', '/proxy/event?shop=x')).status >= 400, true);
  const report = buildFunnelReport(store.funnelSince('2000-01-01'), 7);
  assert.match(report, /Відкрили форму: <b>2<\/b> \(100%\)/);
  assert.match(report, /не заповнили імʼя чи телефон: 1 \(50%\)/);
  assert.match(buildFunnelReport([], 7), /Даних ще немає/);
});

test('звіт A/B показує варіанти з назвами', () => {
  const text = buildAbReport([{ id: 'cta', title: 'Кнопка', labels: { A: 'Замовити', B: 'Підтвердити' }, winner: 'B', variants: { A: { views: 10, conversions: 1, rate: 10 }, B: { views: 10, conversions: 3, rate: 30 } } }]);
  assert.match(text, /переможець: «Підтвердити»/);
  assert.match(text, /Замовити: 10% \(1 із 10\)/);
});

test('пробний віджет: у межах лімітів Telegram; /widget при відмові пояснює текстом', async () => {
  const zlib = await import('node:zlib');
  const html = buildDigestWidget('☀️ <b>Зведення на 06.10</b>\n\nЗа останню добу: <b>3</b> замовлення на 5 697 ₴ &amp; "лапки"');
  assert.ok(Buffer.byteLength(html) < 32768 && zlib.deflateSync(html, { level: 9 }).length < 4096);
  assert.match(html, /data-text="[^"]*&quot;лапки&quot;"/);
  const { app, fetchFn } = makeApp();
  await say(app, '/widget');
  assert.equal(fetchFn.tg('sendWidget').length, 1);
});

test('зведення: «оплачено без ТТН» не рахує замовлення з ТТН у KeyCRM і старші за 14 днів', async () => {
  const { app, store, now } = makeApp({ cfg: { monobankToken: 'M', publicUrl: 'https://qo.test' } });
  await submit(app, goodBody());
  const id = store.insertPayment({ orderId: 1, invoiceId: 'i1', amount: 20000, kind: 'prepay', url: 'u', createdBy: 'x', createdAt: now().getTime() });
  store.setPaymentStatus(id, 'success', now().getTime());
  const count = () => store.digestCounts({ since: 0, payValidSince: 0, storageBy: '2099-01-01', ttnSince: now().getTime() - 14 * 24 * 3600e3 }).paidNoTtn;
  assert.equal(count(), 1);
  now.advance(15 * 24 * 3600e3);
  assert.equal(count(), 0, 'старе замовлення');
  now.advance(-15 * 24 * 3600e3);
  store.markConversion(1, now().getTime(), 189900);
  assert.equal(count(), 0, 'у KeyCRM уже є оплата і ТТН');
});

test('картка попереджає про номер, який раніше не забрав посилку, і не вітає його «раді бачити»', async () => {
  const { app, fetchFn, store, now } = makeApp();
  await submit(app, goodBody());
  store.setNpTracking(1, '103', '');
  now.advance(11 * 60_000);
  await submit(app, goodBody({ client_id: 'c-2' }));
  const second = texts(fetchFn).filter((t) => /Швидке замовлення/.test(t))[1];
  assert.match(second, /Цей номер раніше не забрав посилку<\/b>: радимо передоплату/);
  assert.doesNotMatch(second, /Раді бачити/);
  assert.equal(store.refusals('+380000000000', 99), 0);
});

test('попит на відсутнє: /proxy/event soldout зберігає товар і варіант, обрізає й обмежує кількість рядків', async () => {
  const { app, store } = makeApp();
  const hit = (body) => call(app, { url: signedUrl('/proxy/event'), body });
  await hit({ event: 'soldout', product: 'Худі Test', variant: 'Розмір: XL' });
  await hit({ event: 'soldout', product: 'Худі Test', variant: 'Розмір: XL' });
  await hit({ event: 'soldout', product: 'x'.repeat(500), variant: 'Колір:\u0007 Білий' });
  await hit({ event: 'soldout', product: '', variant: 'Розмір: S' });
  const rows = store.demandSince('2000-01-01', 10);
  assert.deepEqual({ ...rows[0] }, { product: 'Худі Test', variant: 'Розмір: XL', n: 2 });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].product.length, 120);
  assert.equal(rows[1].variant, 'Колір:  Білий');
  for (let i = 0; i < 5; i++) store.demandHit('2025-01-01', 'main', `p${i}`, 'v', 3);
  assert.equal(store.demandSince('2025-01-01', 50).filter((r) => /^p\d$/.test(r.product)).length, 3);
});

test('тижневий звіт: форма, попит, тест і менеджери', async () => {
  const { buildWeeklyReport } = await import('../server/report.js');
  const order = (by, wait) => ({ status: 'taken', status_by: by, created_at: 0, first_response_at: wait * 60_000, data: { totalCents: 100000, quantity: 1, productTitle: 'Худі' } });
  const extra = {
    from: 0, to: 7 * 24 * 3600e3, timezone: 'Europe/Kyiv',
    funnel: [{ event: 'open', n: 200 }, { event: 'step2', n: 80 }, { event: 'submit', n: 20 }, { event: 'close_contacts', n: 90 }, { event: 'close_options', n: 40 }],
    demand: [{ product: 'Худі <b>', variant: 'Розмір: XL', n: 7 }],
    ab: [{ id: 'cta', title: 'Кнопка', labels: { A: 'Замовити', B: 'Підтвердити' }, winner: null, variants: { A: { views: 10, conversions: 1, rate: 10 }, B: { views: 10, conversions: 2, rate: 20 } } }],
  };
  const text = buildWeeklyReport([order('Оля', 10), order('Оля', 20), order('Іра', 5)], extra);
  assert.match(text, /Відкрили: 200 · дійшли до контактів: 80 \(40%\) · оформили: 20 \(10%\)/);
  assert.match(text, /Найчастіше закривають, коли не заповнили імʼя чи телефон: 90/);
  assert.match(text, /Худі &lt;b&gt;, Розмір: XL: 7/);
  assert.match(text, /Оля: 2 замовлення, відповідь у середньому за 15 хв/);
  assert.match(text, /Кнопка<\/b> · триває/);
  assert.match(buildWeeklyReport([], extra), /Замовлень за цей період не було[\s\S]*Форма на сайті/);
});

test('/crm: повторна передача замовлення в KeyCRM без дубля; невідомий номер', async () => {
  const { app, fetchFn, store } = makeApp({ cfg: { keycrmToken: 'crm' } });
  fetchFn.fail.keycrm = true;
  await submit(app, goodBody());
  const order = store.getOrder(1);
  assert.equal(order.crm_order_id, null);
  const posts = () => fetchFn.crm().filter((c) => c.method === 'POST' && c.url.endsWith('/v1/order'));
  await say(app, `/crm ${order.order_number}`);
  assert.match(texts(fetchFn).at(-1), /Не вдалося передати/);
  fetchFn.fail.keycrm = false;
  await say(app, `/crm #${order.order_number}`);
  assert.match(texts(fetchFn).at(-1), /передано в KeyCRM \(№ 777\)/);
  assert.equal(store.getOrder(1).crm_state, 'sent');
  const created = posts().length;
  await say(app, `/crm ${order.order_number}`);
  assert.equal(posts().length, created);
  await say(app, '/crm 19990101-000000');
  assert.match(texts(fetchFn).at(-1), /не знайдено/);
});

test('KeyCRM відхиляє ключ: сигнал одразу й один раз, кнопка повтору, рядок у зведенні', async () => {
  const { app, fetchFn, store, now } = makeApp({ cfg: { keycrmToken: 'crm' } });
  const real = fetchFn.fail;
  fetchFn.fail.keycrm = true;
  fetchFn.fail.keycrmStatus = 401;
  await submit(app, goodBody());
  await app.tick();
  const alerts = () => fetchFn.tg('sendMessage').filter((c) => /не приймає ключ/.test(c.body.text));
  assert.equal(alerts().length, 1);
  assert.equal(alerts()[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'crm:1');
  now.advance(11 * 60_000);
  const digest = () => { const all = texts(fetchFn); return all.at(-1); };
  await say(app, '/digest');
  assert.match(digest(), /Не передано в KeyCRM: <b>1<\/b>/);
  assert.match(digest(), new RegExp(`<code>/crm ${store.getOrder(1).order_number}</code>`));
  real.keycrm = false;
  await call(app, { url: '/telegram/webhook', headers, body: { callback_query: { id: 'cb', data: 'crm:1', from: { id: 55 }, message: { message_id: 300, chat: { id: -100500 }, text: 'T' } } } });
  assert.match(texts(fetchFn).at(-1), /передано в KeyCRM/);
  assert.equal(store.getOrder(1).crm_state, 'sent');
  await say(app, '/digest');
  assert.doesNotMatch(digest(), /Не передано в KeyCRM/);
});

test('/demand: топ відсутніх варіантів; порожній період', async () => {
  const { app, fetchFn, store } = makeApp();
  await say(app, '/demand');
  assert.match(texts(fetchFn).at(-1), /ніхто не натискав/);
  const day = new Date().toISOString().slice(0, 10);
  store.demandHit('2025-10-05', 'monoclo', 'Худі Lexus', 'Розмір: XL');
  store.demandHit('2025-10-05', 'monoclo', 'Худі Lexus', 'Розмір: XL');
  await say(app, '/demand 90');
  assert.match(texts(fetchFn).at(-1), /1\. Худі Lexus, Розмір: XL: <b>2<\/b>/);
  assert.ok(day);
});

test('неоплачений рахунок: одне нагадування з текстом клієнту; оплачений не нагадуємо', async () => {
  // 05.10.2025 09:00Z = 12:00 Київ, робочий час
  const { app, fetchFn, now } = makeApp({ at: '2025-10-06T07:00:00Z', cfg: { monobankToken: 'M', publicUrl: 'https://qo.test', digestEnabled: false } });
  await submit(app, goodBody());
  await call(app, { url: '/telegram/webhook', headers, body: { callback_query: { id: 'cb', data: 'pay:link', from: { id: 55, first_name: 'Оля' }, message: { message_id: 101, chat: { id: -100500 }, text: 'T', entities: [] } } } });
  const reminders = () => texts(fetchFn).filter((t) => /не оплачено вже/.test(t));
  now.advance(2 * 3600e3);
  await app.tick();
  assert.equal(reminders().length, 0);
  now.advance(1.5 * 3600e3);
  await app.tick();
  await app.tick();
  assert.equal(reminders().length, 1);
  assert.match(reminders()[0], /<code>Добрий день! Нагадуємо про передоплату .*pay\.mono\.bank/);
});
