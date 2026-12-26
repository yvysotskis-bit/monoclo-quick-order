import crypto from 'node:crypto';
import { verifyProxySignature } from './proxy-signature.js';
import { validateSubmission, normalizePhone } from './validate.js';
import { CUSTOM_PRODUCT_ID, MAX_PHOTOS, MAX_PHOTO_BYTES, customItems, customOptions, sniffImage, validateCustomBrief } from './custom-print.js';
import { createCertificates } from './certificates.js';
import { fetchProduct, optionPairs } from './shopify-product.js';
import { createTelegram } from './telegram.js';
import { createBackup } from './backup.js';
import { createSizeAdvisor, sizeOf } from './sizes.js';
import { createExperiments } from './experiments.js';
import { createKeycrm } from './keycrm.js';
import { createNovaPoshta, npDateKey } from './novaposhta.js';
import { createTtnService } from './ttn.js';
import { createMonobank } from './monobank.js';
import { createConversions } from './conversions.js';
import {
  dateKey,
  effectiveStart,
  formatDateTime,
  formatDayMonth,
  formatTime,
  hourOf,
  isWorkingTime,
  isoWeekday,
  orderNumber,
} from './hours.js';
import {
  STATUS_KEYS,
  applyStatus,
  escapeHtml,
  buildOrderMessage,
  buildAmountPrompt,
  buildPaidMessage,
  buildTtnMessage,
  describeDelivery,
  buildTtnFailedMessage,
  ttnKeyboard,
  ttnNoCodKeyboard,
  ttnSenderPaysKeyboard,
  ttnAmbiguousKeyboard,
  buildPayFailedMessage,
  buildReversedMessage,
  buildPartialRefundMessage,
  buildAmountMismatchMessage,
  buildPaymentMessage,
  parseAmountKopecks,
  PAYMENT_KIND,
  buildReminder,
  buildUnpaidReminder,
  buildStorageReminder,
  buildReceivedMessage,
  newOrderKeyboard,
  viberLink,
  statusKeyboard,
} from './message.js';
import { createBgTokens } from './bg-token.js';
import { createDesigns, DesignError, PART_BYTES } from './designs.js';
import { createSketches, SketchError } from './sketches.js';
import { buildDigestWidget } from './widget.js';
import { buildAbReport, buildDailyDigest, buildFunnelReport, buildWeeklyReport, buildDemandReport } from './report.js';

const MAX_BODY_BYTES = 16 * 1024;
const PROXY_MAX_AGE_SEC = 10 * 60;
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
const STUCK_ALERT_SEC = 10 * 60;
const PROMPT_TTL_MS = 30 * 60 * 1000;
// Події воронки форми, які приймає /proxy/event
const FUNNEL_EVENTS = ['open', 'step2', 'submit', 'close_options', 'close_contacts', 'close_delivery', 'close_ready'];
// Конструктор «Свій принт»: браузер шле кожну подію раз за візит. st_pay, st_paid і st_ok рахує сам сервер
const STUDIO_EVENTS = ['st_open', 'st_photo', 'st_text', 'st_template', 'st_bg', 'st_model', 'st_share', 'st_remind', 'st_form', 'st_submit', 'st_elem', 'st_set', 'st_team', 'st_sample'];
const SITE_PAYER = 'клієнт на сайті';
const STATUS_ACTION = new RegExp(`^st:(${[...STATUS_KEYS, 'reset'].join('|')})$`);

class HttpError extends Error {
  constructor(status, code, message, field) {
    super(message);
    Object.assign(this, { status, code, field });
  }
}

async function readBuffer(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'too_large', 'Запит завеликий');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, maxBytes) {
  return (await readBuffer(req, maxBytes)).toString('utf8');
}

async function readJson(req, maxBytes) {
  try {
    return JSON.parse((await readBody(req, maxBytes)) || '{}');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'bad_request', 'Некоректний запит');
  }
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const fingerprintOf = ({ phone, variantId, quantity }) => `${phone}|${variantId}|${quantity}`;

export function createApp({ config, store, fetchFn = fetch, now = () => new Date(), log = console }) {
  // Магазини (див. config.shops); без списку — лише основний, як раніше
  const shops = config.shops?.length ? config.shops : [{
    key: 'main', shop: config.shop, apiSecret: config.apiSecret, storeOrigin: config.storeOrigin,
    keycrmSourceId: config.keycrmSourceId, tag: '#Monoclo', name: '', full: true,
  }];
  const shopByKey = (key) => shops.find((s) => s.key === (key || 'main')) || shops[0];
  // Повні функції (оплата, ТТН, покупки в рекламу) — лише для основного магазину
  const isFull = (order) => shopByKey(order?.data?.shop).full !== false;
  // Магазин запиту App Proxy: знайдений за параметром shop і з дійсним підписом його секретом
  const proxyShop = (url) => {
    const s = shops.find((x) => x.shop === url.searchParams.get('shop'));
    return s && verifyProxySignature(url.searchParams, s.apiSecret) ? s : null;
  };
  const telegram = createTelegram({
    token: config.telegramToken,
    chatId: config.telegramChatId,
    fetchFn,
  });
  const experiments = createExperiments({ store, config, telegram, now, log });
  const sizeAdvisor = createSizeAdvisor({ store, minSamples: config.sizeAdvisorMin ?? 5, now: () => now().getTime() });
  const backup = createBackup({ config, store, telegram, fetchFn, now, log });
  const bgTokens = createBgTokens({ store, now });
  const designs = createDesigns({ store, dir: config.designsDir, publicUrl: config.publicUrl, storeOrigin: config.storeOrigin, now, log });
  const keycrm = config.keycrmToken
    ? createKeycrm({
      token: config.keycrmToken,
      sourceId: config.keycrmSourceId,
      statusMap: config.keycrmStatusMap,
      deliveryServiceId: config.keycrmNovaPoshtaServiceId,
      fetchFn,
    })
    : null;
  const novaPoshta = config.novaPoshtaApiKey
    ? createNovaPoshta({ apiKey: config.novaPoshtaApiKey, fetchFn })
    : null;

  const ttnService = novaPoshta ? createTtnService({ np: novaPoshta, config, store, now }) : null;
  const certificates = createCertificates({ config, store, keycrm, telegram, now, log });
  const conversions = createConversions({ config, store, keycrm, fetchFn, now, log, notify: (text) => telegram.sendText(text) });

  // Передоплата працює, лише коли є токен Monobank і публічна адреса сервера (для вебхука)
  const monobank = config.monobankToken && config.publicUrl
    ? createMonobank({ token: config.monobankToken, fetchFn })
    : null;
  // Що показувати на кнопках оплати для конкретного замовлення
  const payInfo = (order) => {
    if (!monobank || !isFull(order)) return null;
    const paidCents = store.paidTotal(order.id);
    return {
      prepayUah: config.prepayAmountUah,
      paidCents,
      remainingCents: Math.max(order.data.totalCents - paidCents, 0),
    };
  };

  // Замовлення, які зараз відправляються: щоб фонова черга не дублювала їх
  const inFlight = new Set();
  const once = (key, id, fn) => {
    const token = `${key}:${id}`;
    if (inFlight.has(token)) return Promise.resolve(false);
    inFlight.add(token);
    return fn().finally(() => inFlight.delete(token));
  };

  /* ---------- Доставка ---------- */

  function deliverTelegram(order) {
    return once('tg', order.id, async () => {
      const d = order.data;
      const delayed = now().getTime() - order.created_at > 2 * 60_000;
      // Постійний клієнт: скільки замовлень цього номера вже було і який розмір брали минулого разу
      const earlier = d.phone ? store.customerHistory(d.phone, order.id) : [];
      const text = buildOrderMessage({
        ...d,
        repeat: earlier.length ? { count: earlier.length, lastSize: earlier.map(sizeOf).find(Boolean) || '' } : null,
        refusals: d.phone ? store.refusals(d.phone, order.id) : 0,
        orderNumber: order.order_number,
        when: formatDateTime(new Date(order.created_at), config.timezone),
        delayed,
      });
      try {
        const message = await telegram.sendOrder(text, newOrderKeyboard(d.productUrl, d.phone, config.publicUrl, payInfo(order)));
        store.markTelegramSent(order.id, message?.message_id ?? null);
        return true;
      } catch (err) {
        log.error('telegram send failed', err.message);
        store.markTelegramFailed(order.id, err.message, now().getTime());
        return false;
      }
    });
  }

  function deliverCrm(order) {
    return once('crm', order.id, async () => {
      if (!keycrm) {
        store.markCrmSkipped(order.id);
        return false;
      }
      try {
        const crmId = await keycrm.createOrder(order, { sourceId: shopByKey(order.data.shop).keycrmSourceId });
        store.markCrmSent(order.id, crmId);
        // Якщо менеджер уже встиг змінити статус у Telegram, підтягуємо його в CRM
        // (якщо оновлення не вдасться, його підхопить syncStatuses у фоновій черзі)
        await syncStatuses();
        const fresh = store.getOrder(order.id);
        for (const payment of store.paymentsForOrder(order.id)) {
          if (payment.status === 'success' && !payment.crm_synced) await syncCrmPayment(payment, { ...fresh, crm_order_id: crmId });
        }
        return true;
      } catch (err) {
        log.error('keycrm create failed', err.message);
        const gaveUp = store.markCrmFailed(order.id, err.message, now().getTime());
        const retryButton = { inline_keyboard: [[{ text: '🔁 Передати в KeyCRM ще раз', callback_data: `crm:${order.id}` }]] };
        // KeyCRM не приймає ключ: повтори не допоможуть, тому кажемо про це одразу (не частіше ніж раз на 6 годин)
        const denied = err.status === 401 || err.status === 403;
        if (denied && now().getTime() - Number(store.getMeta('crm_auth_alert') || 0) >= 6 * 3600e3) {
          store.setMeta('crm_auth_alert', now().getTime());
          await telegram
            .sendText('🔑 <b>KeyCRM не приймає ключ доступу</b>: замовлення туди не передаються. Оновіть <code>KEYCRM_API_KEY</code> у Render (Environment). Після цього бот сам передасть усе, що накопичилось.', { replyTo: order.tg_message_id || undefined, replyMarkup: retryButton })
            .catch(() => {});
        } else if (gaveUp) {
          await telegram
            .sendText(`⚠️ Не вдалося передати замовлення #${order.order_number} у KeyCRM. Спробуйте кнопкою нижче або додайте його вручну.`, { replyTo: order.tg_message_id || undefined, replyMarkup: retryButton })
            .catch(() => {});
        }
        return false;
      }
    });
  }

  // Повтори синхронізації з KeyCRM з наростаючою паузою на кожну сутність (замовлення, платіж): одна «отруєна» позиція
  // (наприклад, замовлення, видалене в KeyCRM) не має щоциклу витрачати спільний ліміт запитів і блокувати решту.
  // Стан у памʼяті: після перезапуску повтори починаються знову, що безпечно
  const retryState = new Map();
  const canRetry = (key) => (retryState.get(key)?.next ?? 0) <= now().getTime();
  const retryFailed = (key) => {
    const n = (retryState.get(key)?.n || 0) + 1;
    retryState.set(key, { n, next: now().getTime() + Math.min(30_000 * 2 ** n, 3600e3) });
  };
  // Помилка «ця сутність недоступна назавжди» (замовлення видалено), а не тимчасовий збій сервісу
  const isGone = (err) => err?.status === 404;
  // Збій самого сервісу чи ліміту: далі пробувати марно, чекаємо наступного циклу
  const isOutage = (err) => !err?.status || err.status === 429 || err.status >= 500;

  // Оплата, що вже надійшла, фіксується в замовленні KeyCRM (якщо вказано спосіб оплати)
  // Платіж потрапляє в KeyCRM рівно один раз: вебхук і фонова черга не працюють одночасно, а перед додаванням
  // перевіряється, чи такого платежу (за номером рахунку в описі) там уже немає, наприклад, якщо відповідь KeyCRM загубилась.
  function syncCrmPayment(payment, order) {
    if (!keycrm || !config.keycrmPaymentMethodId || !order.crm_order_id) return Promise.resolve(false);
    return once('crm-pay', payment.id, async () => {
      if (store.getPayment(payment.id)?.crm_synced) return true;
      if (!canRetry(`pay:${payment.id}`)) return false;
      try {
        if (!(await keycrm.hasPayment(order.crm_order_id, payment.invoice_id))) {
          await keycrm.addPayment(order.crm_order_id, {
            methodId: config.keycrmPaymentMethodId,
            amountUah: payment.amount / 100,
            description: `${PAYMENT_KIND[payment.kind] || 'Оплата'} Monobank, рахунок ${payment.invoice_id}`,
          });
        }
        store.markPaymentSynced(payment.id);
        retryState.delete(`pay:${payment.id}`);
        return true;
      } catch (err) {
        // Замовлення видалили в KeyCRM: платіж записувати нікуди, не мучимо його повторами
        if (isGone(err)) {
          log.error('keycrm payment: замовлення видалено в KeyCRM', `платіж ${payment.id}`);
          store.markPaymentSynced(payment.id);
          return false;
        }
        log.error('keycrm payment failed', err.message);
        retryFailed(`pay:${payment.id}`);
        return false;
      }
    });
  }

  // Статус замовлення в KeyCRM доганяє наш: збій окремого оновлення не губить зміну назавжди
  async function syncStatuses() {
    if (!keycrm) return;
    for (const order of store.statusDrift()) {
      const key = `status:${order.id}`;
      if (!canRetry(key)) continue;
      try {
        if (keycrm.statusMap[order.status]) await keycrm.updateStatus(order.crm_order_id, order.status);
        store.markCrmStatus(order.id, order.status);
        retryState.delete(key);
      } catch (err) {
        log.error('keycrm status', err.message);
        // Замовлення видалили в KeyCRM: зупиняємо спроби, інакше воно вічно стоїть першим у черзі й блокує решту
        if (isGone(err)) { store.markCrmStatus(order.id, order.status); continue; }
        retryFailed(key);
        // Збій сервісу: решта теж не пройде, чекаємо наступного циклу. Відмова щодо одного замовлення решту не блокує
        if (isOutage(err)) break;
      }
    }
  }

  /* ---------- Приймання замовлення ---------- */

  // Запит має прийти через App Proxy одного з наших магазинів; повертає магазин або кидає HttpError
  function authorizeProxy(url) {
    const shop = proxyShop(url);
    const shopParam = url.searchParams.get('shop');
    const matched = shops.find((s) => s.shop === shopParam);
    const knownShop = Boolean(matched);
    if (!shop && (knownShop || !verifyProxySignature(url.searchParams, config.apiSecret))) {
      // Без самого секрету: лише те, що допомагає знайти причину
      const checked = matched || shops[0];
      log.error('bad proxy signature', JSON.stringify({
        hasSignature: url.searchParams.has('signature'),
        params: [...new Set(url.searchParams.keys())],
        shopParam,
        matchedShop: matched ? matched.key : null,
        configuredShops: shops.map((s) => `${s.key}:${s.shop}`),
        secretLength: checked.apiSecret.length,
        // Відбиток замість початку секрету: видно, чи змінився секрет, але жодного його символу в логах
        secretFingerprint: crypto.createHash('sha256').update(checked.apiSecret).digest('hex').slice(0, 6),
      }));
      throw new HttpError(401, 'unauthorized', 'Недійсний підпис');
    }
    const age = Math.abs(Date.now() / 1000 - Number(url.searchParams.get('timestamp')));
    if (!(age <= PROXY_MAX_AGE_SEC)) throw new HttpError(401, 'unauthorized', 'Запит застарів');
    if (!shop) {
      throw new HttpError(403, 'forbidden', 'Магазин не підтримується');
    }
    return shop;
  }

  // Ліміт щедрий: якщо Shopify передає одну й ту саму адресу для всіх, 8 замовлень за 10 хвилин на весь магазин блокували б людей.
  // Основний захист від спаму: підпис проксі, honeypot і ліміт за номером.
  function limitIp(req, nowMs) {
    if (!store.takeHit(`ip:${clientIp(req)}`, 30, 10 * 60_000, nowMs)) {
      log.error('rate limited by ip', clientIp(req));
      throw new HttpError(429, 'rate_limited', 'Забагато спроб. Спробуйте трохи пізніше');
    }
  }

  async function submit(req, url) {
    // 1. Запит має прийти через App Proxy одного з наших магазинів
    const shop = authorizeProxy(url);

    const date = now();
    const nowMs = date.getTime();

    // 2. Ліміт за IP до будь-якої важкої роботи
    limitIp(req, nowMs);

    // 3. Валідація
    const parsed = validateSubmission(await readJson(req), { maxQty: config.maxQty });
    if (!parsed.ok) throw new HttpError(422, parsed.code, parsed.message, parsed.field);
    const input = parsed.value;

    // Спам-боти заповнюють приховане поле: вдаємо успіх, нічого не зберігаємо
    if (input.honeypot) return { ok: true, order_number: orderNumber(date, config.timezone) };

    // 4. Дубль (подвійний клік, ретрай після обриву)
    const fingerprint = fingerprintOf(input);
    const duplicate = store.findDuplicate({
      clientId: input.clientId,
      fingerprint,
      since: nowMs - DUPLICATE_WINDOW_MS,
    });
    if (duplicate) {
      return { ok: true, order_number: duplicate.order_number, after_hours: duplicate.data.afterHours };
    }

    // 5. Ціна й наявність беремо з магазину, а не з форми
    let product;
    try {
      product = await fetchProduct({ fetchFn, origin: shop.storeOrigin, handle: input.handle });
    } catch (err) {
      log.error('product fetch failed', err.message);
      throw new HttpError(502, 'upstream', 'Не вдалося перевірити товар. Спробуйте ще раз');
    }
    if (!product) throw new HttpError(404, 'product_not_found', 'Товар не знайдено');
    const variant = (product.variants || []).find((v) => String(v.id) === input.variantId);
    if (!variant) throw new HttpError(422, 'variant', 'Цей варіант не знайдено', 'variant');
    if (!variant.available) {
      throw new HttpError(409, 'sold_out', 'На жаль, цей варіант щойно закінчився', 'variant');
    }

    // Під час перевірки товару могла надійти така сама заявка (подвійний клік): після await дивимось ще раз,
    // між цією перевіркою і записом у базу немає жодного await
    const raced = store.findDuplicate({ clientId: input.clientId, fingerprint, since: nowMs - DUPLICATE_WINDOW_MS });
    if (raced) return { ok: true, order_number: raced.order_number, after_hours: raced.data.afterHours };
    // Ліміт за номером рахуємо лише для замовлень, які справді дійшли до збереження
    if (!store.takeHit(`phone:${input.phone}`, 3, 60 * 60_000, nowMs)) {
      throw new HttpError(429, 'rate_limited', 'Забагато замовлень з цього номера. Спробуйте пізніше');
    }

    // 6. Спершу зберігаємо: з цього моменту замовлення не загубиться, навіть якщо Telegram або CRM недоступні
    const afterHours = !isWorkingTime(date, config);
    const order = store.insertOrder({
      orderNumber: orderNumber(date, config.timezone),
      clientId: input.clientId,
      fingerprint,
      createdAt: nowMs,
      data: {
        productTitle: product.title,
        productHandle: product.handle,
        productId: product.id ? String(product.id) : '',
        productUrl: input.pageUrl || `${shop.storeOrigin}/products/${product.handle}`,
        variantId: String(variant.id),
        sku: variant.sku || '',
        picture: variant.featured_image?.src || product.featured_image || '',
        options: optionPairs(product, variant),
        quantity: input.quantity,
        unitCents: variant.price,
        totalCents: variant.price * input.quantity,
        currency: config.currency,
        name: input.name,
        surname: input.surname,
        body: input.body,
        phone: input.phone,
        city: input.city,
        delivery: input.delivery,
        comment: input.comment,
        utm: input.utm,
        referrer: input.referrer,
        click: input.click,
        ads: input.ads,
        afterHours,
        // Магазин замовлення: основний не позначаємо, щоб старі й нові замовлення Monoclo виглядали однаково
        ...(shop.key !== 'main' ? { shop: shop.key, brandTag: shop.tag, brandName: shop.name } : {}),
      },
    });

    // 7. Спроба доставити одразу; якщо не вийде, фонова черга повторить
    await Promise.allSettled([deliverTelegram(order), deliverCrm(order)]);
    log.log(JSON.stringify({ event: 'order', number: order.order_number, variant: input.variantId, qty: input.quantity }));
    experiments.convert(input.ab);
    return { ok: true, order_number: order.order_number, after_hours: afterHours };
  }

  /* ---------- Заявка «Свій принт» (форма-бриф на лендингу) ---------- */

  // Те саме, що швидке замовлення (Telegram-група, кнопки статусів і оплати, KeyCRM), але без товару в магазині:
  // виріб друкується під замовлення, ціна - з таблиці сервера (server/custom-print.js), ідея - у коментарі.
  async function submitCustom(req, url) {
    const shop = authorizeProxy(url);
    const date = now();
    const nowMs = date.getTime();
    limitIp(req, nowMs);

    const items = customItems(config.customPrintPrices);
    const parsed = validateCustomBrief(await readJson(req), { maxQty: config.maxQty, items });
    if (!parsed.ok) throw new HttpError(422, parsed.code, parsed.message, parsed.field);
    const input = parsed.value;
    if (input.honeypot) return { ok: true, order_number: orderNumber(date, config.timezone) };

    // інший макет - це інша заявка, навіть коли телефон і виріб ті самі
    const fingerprint = fingerprintOf({ phone: input.phone, variantId: `custom-${input.itemKey}${input.design ? `:${input.design}` : ''}${input.more.map((m) => `+${m.itemKey}.${m.size}.${m.color}.${m.quantity}`).join('')}`, quantity: input.quantity });
    const duplicate = store.findDuplicate({ clientId: input.clientId, fingerprint, since: nowMs - DUPLICATE_WINDOW_MS });
    if (duplicate) return { ok: true, order_number: duplicate.order_number, after_hours: duplicate.data.afterHours, payable: payable(duplicate) };
    if (!store.takeHit(`phone:${input.phone}`, 3, 60 * 60_000, nowMs)) {
      throw new HttpError(429, 'rate_limited', 'Забагато заявок з цього номера. Спробуйте пізніше');
    }

    const afterHours = !isWorkingTime(date, config);
    const unitCents = (input.item.priceUah + input.extraUah) * 100;
    const totalCents = unitCents * input.quantity + input.more.reduce((sum, m) => sum + m.unitCents * m.quantity, 0);
    const design = input.design ? designs.claim(input.design, input.clientId) : null;
    const order = store.insertOrder({
      orderNumber: orderNumber(date, config.timezone),
      clientId: input.clientId,
      fingerprint,
      createdAt: nowMs,
      data: {
        kind: 'custom',
        itemKey: input.itemKey,
        productTitle: `Свій принт · ${input.item.label}`,
        productHandle: 'vlasnyi-print-zamovlennia',
        productId: CUSTOM_PRODUCT_ID,
        productUrl: input.pageUrl || `${shop.storeOrigin}/pages/svii-prynt`,
        variantId: input.item.variantId,
        sku: '',
        picture: '',
        options: customOptions(input, config.maxQty),
        quantity: input.quantity,
        ...(input.bulk ? { bulk: true } : {}),
        unitCents,
        totalCents,
        ...(input.more.length ? { more: input.more.map((m) => ({ itemKey: m.itemKey, title: `Свій принт · ${m.item.label}`, options: customOptions(m, config.maxQty), quantity: m.quantity, unitCents: m.unitCents })) } : {}),
        currency: config.currency,
        name: input.name,
        surname: '',
        body: null,
        phone: input.phone,
        city: input.city,
        delivery: null,
        comment: input.idea,
        photos: input.photos,
        ...(design ? { design: { id: design.id, url: design.url } } : {}),
        certificate: certificates.forBrief(input.certificate),
        utm: input.utm,
        referrer: input.referrer,
        click: input.click,
        ads: input.ads,
        afterHours,
        ...(shop.key !== 'main' ? { shop: shop.key, brandTag: shop.tag, brandName: shop.name } : {}),
      },
    });

    await Promise.allSettled([deliverTelegram(order), deliverCrm(order)]);
    if (order.data.certificate) await certificates.replyToBrief(store.getOrder(order.id));
    if (design) sendDesign(order, design).catch((err) => log.error('design to telegram failed', err.message));
    log.log(JSON.stringify({ event: 'custom', number: order.order_number, item: input.itemKey, qty: input.quantity }));
    return { ok: true, order_number: order.order_number, after_hours: afterHours, value: totalCents / 100, payable: payable(order) };
  }

  // Гурт і сертифікат рахує менеджер, тому оплати на сайті для них немає
  // (priced: менеджер уже назвав суму разом з ескізом)
  const payable = (order) => Boolean(monobank) && isFull(order) && (order.data.priced === true || (!order.data.bulk && !order.data.certificate));

  const sketches = createSketches({ store, telegram, payable, supports: isFull, maxAmountUah: config.payMaxAmountUah, now, log });

  function sketchHit(url, req, key, limit) {
    const shop = authorizeProxy(url);
    if (!store.takeHit(`${key}:${clientIp(req)}`, limit, 10 * 60_000, now().getTime())) throw new HttpError(429, 'rate_limited', 'Забагато запитів. Спробуйте трохи пізніше');
    return shop;
  }

  async function sketchAnswer(req, url) {
    const shop = sketchHit(url, req, 'sketch-post', 20);
    const body = await readJson(req, 8192);
    const { fresh, ...result } = sketches.answer({ token: body?.t, v: body?.v, act: body?.act, text: body?.text });
    if (fresh && result.state === 'ok') store.funnelHit(dateKey(now(), config.timezone), shop.key, 'st_ok');
    return result;
  }

  async function sketchPay(req, url) {
    const shop = sketchHit(url, req, 'sketch-pay', 20);
    const body = await readJson(req, 2048);
    const order = sketches.approved(body?.t);
    return startPayment(order, shop, `${shop.storeOrigin}/pages/konstruktor?eskiz=${body.t}&oplata=1`);
  }

  async function sketchFile(req, res, url) {
    sketchHit(url, req, 'sketch-file', 120);
    const f = await sketches.file(url.searchParams.get('t'), url.searchParams.get('f'));
    res.writeHead(200, {
      'content-type': f.mime,
      'content-length': f.buffer.length,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'x-robots-tag': 'noindex',
    });
    res.end(f.buffer);
  }

  // Заявка цього ж браузера: номер сам по собі нічого не відкриває
  function ownCustomOrder(number, clientId) {
    const order = typeof number === 'string' && /^[\d-]{8,40}$/.test(number) ? store.findByNumber(number) : null;
    if (!order || order.data.kind !== 'custom' || !order.client_id || order.client_id !== clientId) {
      throw new HttpError(404, 'not_found', 'Заявку не знайдено');
    }
    return order;
  }

  // Оплата заявки одразу на сайті. Лише повна сума: річ зі своїм принтом друкують після повної передоплати (Юрій 26.12)
  async function payCustom(req, url) {
    const shop = authorizeProxy(url);
    const t = now().getTime();
    limitIp(req, t);
    const body = await readJson(req, 2048);
    const order = ownCustomOrder(body?.order_number, body?.client_id);
    if (!monobank || !isFull(order)) throw new HttpError(503, 'pay_off', 'Онлайн-оплата зараз недоступна. Менеджер надішле посилання');
    if (t - order.created_at > 24 * 3600e3 || ['spam', 'cancelled'].includes(order.status)) throw new HttpError(410, 'expired', 'Заявка вже неактивна. Напишіть менеджеру');
    return startPayment(order, shop, `${shop.storeOrigin}/pages/konstruktor?oplata=${order.order_number}`);
  }

  async function startPayment(order, shop, redirectUrl) {
    if (!monobank || !isFull(order)) throw new HttpError(503, 'pay_off', 'Онлайн-оплата зараз недоступна. Менеджер надішле посилання');
    if (!payable(order)) throw new HttpError(409, 'manager', 'Суму для цієї заявки підтвердить менеджер');
    const amount = order.data.totalCents - store.paidTotal(order.id);
    if (amount <= 0) return { ok: true, paid: true };
    let issued;
    try {
      issued = await once('pay', order.id, () => issuePayment({
        order, amount, kind: 'full', actor: SITE_PAYER, redirectUrl,
      }));
    } catch (err) {
      log.error('site payment failed', err.message);
      throw new HttpError(502, 'upstream', 'Банк не відповів. Спробуйте ще раз або дочекайтеся посилання від менеджера');
    }
    if (!issued) throw new HttpError(409, 'busy', 'Посилання вже створюється, зачекайте секунду');
    if (!issued.reused) {
      store.funnelHit(dateKey(now(), config.timezone), shop.key, 'st_pay');
      // Менеджер бачить посилання в групі: якщо клієнт не доплатив, його можна надіслати ще раз
      postPaymentLink(order, issued.payment, store.getOrder(order.id).tg_message_id || undefined).catch((err) => log.error('payment link notice failed', err.message));
    }
    return { ok: true, url: issued.payment.url };
  }

  // Клієнт повернувся з банку: банк веде сюди і після оплати, і після відмови, тому сторінка питає справжній стан
  function customPayStatus(req, url) {
    authorizeProxy(url);
    if (!store.takeHit(`paystatus:${clientIp(req)}`, 60, 10 * 60_000, now().getTime())) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    const order = ownCustomOrder(url.searchParams.get('n'), url.searchParams.get('client_id'));
    return { ok: true, paid: store.paidTotal(order.id) >= order.data.totalCents, value: order.data.totalCents / 100 };
  }

  // Перепустка для видалення фону (server/bg-token.js)
  function bgToken(req, url) {
    authorizeProxy(url);
    const token = bgTokens.issue(clientIp(req));
    if (!token) throw new HttpError(429, 'bg_limit', 'На сьогодні ліміт видалення фону вичерпано. Дизайнер прибере фон безкоштовно');
    return { ok: true, token };
  }

  // Макет фотографією, оригінали документами. Клієнт на це не чекає, а якщо Telegram не прийме файл,
  // усе лишається за посиланням у картці заявки
  async function sendDesign(order, { id, originals }) {
    const replyTo = store.getOrder(order.id).tg_message_id || undefined;
    for (const key of ['sheet', ...originals]) {
      const f = designs.file(id, key);
      if (!f) continue;
      const file = { buffer: f.buffer, filename: `${order.order_number}-${key === 'sheet' ? 'maket' : `original-${Number(key.slice(1))}`}.${f.ext}`, mime: f.mime };
      const caption = `${key === 'sheet' ? '🖼 Макет' : '📎 Оригінал для друку'} до заявки #${order.order_number}`;
      await telegram[key === 'sheet' ? 'sendFile' : 'sendDocument'](file, { caption, replyTo });
    }
  }

  /* ---------- Макети конструктора (server/designs.js) ---------- */

  async function designRequest(req, url) {
    authorizeProxy(url);
    const t = now().getTime();
    const print = url.pathname.startsWith('/proxy/design/print'); // файли для друку, з ключем менеджера
    const part = url.pathname.endsWith('/part');
    // Окремі ліміти: великий оригінал іде десятком частин і не має з'їдати ліміт заявок
    if (!store.takeHit(`design${part ? '-part' : ''}:${clientIp(req)}`, part ? 300 : 20, 60 * 60_000, t)) throw new HttpError(429, 'rate_limited', 'Забагато спроб. Спробуйте трохи пізніше');
    const raw = await readJson(req, part ? Math.ceil(PART_BYTES * 1.4) + 4096 : 64 * 1024);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    if (print) return part ? designs.printPart(body) : designs.printStart(body);
    return part ? designs.putPart(body) : designs.create(body, body.client_id);
  }

  function sendDesignFile(res, id, key) {
    const f = designs.file(id, key);
    if (!f) throw new HttpError(404, 'not_found', 'Файл не знайдено');
    const inline = /^image\/(jpeg|png|webp)$/.test(f.mime);
    res.writeHead(200, {
      'content-type': f.mime,
      'content-length': f.buffer.length,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="maket-${id}-${key}.${f.ext}"`,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'x-robots-tag': 'noindex',
    });
    res.end(f.buffer);
  }

  // Фото до заявки «Свій принт»: браузер стискає кожне фото (до ~2000 px) і надсилає окремим запитом після заявки.
  // Приймаємо лише від того самого браузера (client_id), протягом години після заявки, до MAX_PHOTOS фото на заявку.
  // Фото не зберігаються на сервері: одразу йдуть у Telegram відповіддю на картку заявки.
  const PHOTO_BODY_BYTES = Math.ceil(MAX_PHOTO_BYTES * 1.4) + 4096;
  async function submitCustomPhoto(req, url) {
    authorizeProxy(url);
    const nowMs = now().getTime();
    limitIp(req, nowMs);
    const parsedBody = await readJson(req, PHOTO_BODY_BYTES);
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};
    const number = typeof body.order_number === 'string' ? body.order_number : '';
    const order = /^[\d-]{8,40}$/.test(number) ? store.findByNumber(number) : null;
    if (!order || order.data.kind !== 'custom' || !order.client_id || order.client_id !== body.client_id) {
      throw new HttpError(404, 'not_found', 'Заявку не знайдено');
    }
    if (nowMs - order.created_at > 60 * 60_000) throw new HttpError(410, 'expired', 'Час для фото минув - надішліть їх у Telegram');
    const raw = typeof body.image === 'string' ? body.image.replace(/^data:[^,]*,/, '') : '';
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) throw new HttpError(413, 'too_large', 'Фото завелике');
    const type = sniffImage(buffer);
    if (!type) throw new HttpError(415, 'bad_type', 'Підтримуються фото JPG, PNG або WEBP');
    if (!store.takeHit(`photo:${order.id}`, MAX_PHOTOS, 2 * 60 * 60_000, nowMs)) {
      throw new HttpError(429, 'rate_limited', `Не більше ${MAX_PHOTOS} фото до однієї заявки`);
    }
    const index = Number.isInteger(body.index) ? body.index : 0;
    const total = Number.isInteger(body.total) ? body.total : 0;
    const fresh = store.getOrder(order.id);
    try {
      await telegram.sendFile(
        { buffer, filename: `zayavka-${order.order_number}-${index || 1}.${type.ext}`, mime: type.mime },
        {
          caption: `📎 Фото до заявки #${order.order_number}${index && total ? ` (${index}/${total})` : ''}`,
          replyTo: fresh.tg_message_id || undefined,
        },
      );
    } catch (err) {
      log.error('telegram photo failed', err.message);
      throw new HttpError(502, 'upstream', 'Не вдалося передати фото - надішліть його в Telegram');
    }
    return { ok: true };
  }

  /* ---------- Статуси з Telegram ---------- */

  // Telegram може доставити той самий апдейт двічі (повтор після повільної відповіді): друга копія ігнорується
  const seenUpdates = new Set();

  async function telegramWebhook(req) {
    if (!safeEqual(req.headers['x-telegram-bot-api-secret-token'] || '', config.telegramWebhookSecret)) {
      throw new HttpError(401, 'unauthorized', 'Unauthorized');
    }
    const parsedUpdate = await readJson(req);
    const update = parsedUpdate && typeof parsedUpdate === 'object' && !Array.isArray(parsedUpdate) ? parsedUpdate : {};
    if (update.update_id != null) {
      if (seenUpdates.has(update.update_id)) return { ok: true };
      seenUpdates.add(update.update_id);
      if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);
    }
    // Збій обробки не повертаємо як 5xx: Telegram тоді повторював би апдейт (і дії) знову й знову
    try {
      return await handleTelegramUpdate(update);
    } catch (err) {
      log.error('telegram update failed', err.message);
      return { ok: true };
    }
  }

  // Команди менеджера в робочій групі: /digest, /ab, /funnel, /widget
  // Повторна передача в KeyCRM на прохання менеджера; повертає текст відповіді
  async function resendCrm(order) {
    if (!keycrm) return 'KeyCRM не підключено.';
    store.resetCrm(order.id);
    const ok = await deliverCrm(store.getOrder(order.id));
    const fresh = store.getOrder(order.id);
    return ok
      ? `✅ Замовлення #${order.order_number} передано в KeyCRM (№ ${fresh.crm_order_id}).`
      : `⚠️ Не вдалося передати #${order.order_number} у KeyCRM: ${escapeHtml(fresh.crm_error || 'спробуйте ще раз за хвилину')}. Бот повторить спробу сам.`;
  }

  async function managerCommand(m) {
    // /crm 20261220-125615: повторна передача замовлення в KeyCRM (якщо воно там уже є, дубль не створюється)
    const crm = /^\/crm(?:@\w+)?\s+#?([\w-]+)\s*$/i.exec(String(m.text || '').trim());
    if (crm) {
      const order = store.findByNumber(crm[1]);
      await telegram.sendText(order ? await resendCrm(order) : `Замовлення #${escapeHtml(crm[1])} не знайдено.`, { replyTo: m.message_id });
      return true;
    }
    const match = /^\/(digest|ab|funnel|widget|demand)(?:@\w+)?(?:\s+(\d+))?\s*$/i.exec(String(m.text || '').trim());
    if (!match) return false;
    const cmd = match[1].toLowerCase();
    const reply = (text) => telegram.sendText(text, { replyTo: m.message_id });
    if (cmd === 'digest') await reply(dailyDigestText(now()));
    if (cmd === 'ab') await reply(buildAbReport(experiments.enabled ? experiments.summary() : []));
    if (cmd === 'funnel') {
      const days = Math.min(Math.max(Number(match[2]) || 7, 1), 90);
      await reply(buildFunnelReport(store.funnelSince(dateKey(new Date(now().getTime() - (days - 1) * 24 * 3600e3), config.timezone)), days));
    }
    if (cmd === 'demand') {
      const days = Math.min(Math.max(Number(match[2]) || 30, 1), 90);
      await reply(buildDemandReport(store.demandSince(dateKey(new Date(now().getTime() - (days - 1) * 24 * 3600e3), config.timezone), 15), days));
    }
    if (cmd === 'widget') {
      // Пробний віджет (новий формат Telegram): якщо бот чи застосунок його ще не підтримує, пояснюємо це текстом
      try {
        await telegram.sendWidget(buildDigestWidget(dailyDigestText(now())));
      } catch (err) {
        log.error('widget pilot failed', err.message);
        await reply(`Віджети для цього бота поки недоступні: ${escapeHtml(err.message)}`);
      }
    }
    return true;
  }

  async function handleTelegramUpdate(update) {
    if (update.message) {
      // Менеджер написав у групі код сертифіката - відповідаємо станом і кнопкою погашення
      const m = update.message;
      if (String(m.chat?.id) === telegram.chatId && !m.from?.is_bot && await managerCommand(m)) return { ok: true };
      // Картинка у відповідь на картку заявки «Свій принт» - це ескіз на погодження
      if (String(m.chat?.id) === telegram.chatId && !m.from?.is_bot && await sketches.fromMessage(m, { actor: actorName(m.from), storeOrigin: config.storeOrigin })) return { ok: true };
      if (String(m.chat?.id) === telegram.chatId && !m.reply_to_message && !m.from?.is_bot && await certificates.lookupMessage(m)) return { ok: true };
      // Відповідь менеджера на прохання ввести суму
      return amountReply(m);
    }

    const query = update.callback_query;
    if (!query?.message || String(query.message.chat?.id) !== telegram.chatId) return { ok: true };

    if (query.data === 'pay:link') return paymentLink(query, 'prepay');
    if (query.data === 'pay:full') return paymentLink(query, 'full');
    if (query.data === 'pay:custom') return customAmountPrompt(query);
    if (/^ttn0?:\d+(:s)?$/.test(query.data || '')) return createTtn(query);
    // Менеджер перевірив кабінет Нової пошти й підтвердив повторне створення
    const confirmed = /^ttnok:(\d+)$/.exec(query.data || '');
    if (confirmed) {
      store.deleteMeta(`ttn_ambiguous:${confirmed[1]}`);
      return createTtn({ ...query, data: `ttn:${confirmed[1]}`, confirmed: true });
    }
    const crmRetry = /^crm:(\d+)$/.exec(query.data || '');
    if (crmRetry) {
      const order = store.getOrder(Number(crmRetry[1]));
      await telegram.answerCallback(query.id, order ? 'Передаю в KeyCRM…' : 'Замовлення не знайдено').catch(() => {});
      if (order) await telegram.sendText(await resendCrm(order), { replyTo: query.message.message_id }).catch(() => {});
      return { ok: true };
    }
    if (/^cert:/.test(query.data || '')) { await certificates.callback(query, actorName(query.from)); return { ok: true }; }

    const match = STATUS_ACTION.exec(query.data || '');
    if (!match) return { ok: true };
    const action = match[1];
    const actor = [query.from?.first_name, query.from?.last_name].filter(Boolean).join(' ')
      || query.from?.username || 'менеджер';
    const date = now();
    const message = query.message;

    const order = store.findByMessageId(message.message_id);
    const status = action === 'reset' ? 'new' : action;
    if (order) {
      store.setStatus(order.id, status, actor, date.getTime());
      await syncStatuses();
    }

    const next = applyStatus(
      { text: message.text || '', entities: message.entities },
      action,
      actor,
      formatTime(date, config.timezone),
    );
    try {
      await telegram.editMessage({
        messageId: message.message_id,
        text: next.text,
        entities: next.entities,
        replyMarkup: statusKeyboard(action, message.reply_markup, order ? payInfo(order) : null),
      });
      await telegram.answerCallback(query.id);
    } catch (err) {
      log.error('telegram callback failed', err.message);
      await telegram.answerCallback(query.id, 'Не вдалося оновити статус').catch(() => {});
    }
    return { ok: true };
  }

  /* ---------- Оплата (Monobank) ---------- */

  const actorName = (from) => [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || 'менеджер';

  // Створює рахунок (або повертає чинний на ту саму суму). Неоплачені рахунки з іншою сумою закриваються,
  // щоб клієнт не заплатив за двома посиланнями.
  async function issuePayment({ order, amount, kind, actor, redirectUrl = config.storeOrigin }) {
    const nowMs = now().getTime();
    const active = store.activePayments(order.id, nowMs - config.payValiditySeconds * 1000);
    const same = active.find((p) => p.amount === amount);
    if (same) return { payment: same, reused: true };

    for (const old of active) {
      try {
        await monobank.removeInvoice(old.invoice_id);
        store.setPaymentStatus(old.id, 'removed');
      } catch (err) {
        log.error('remove invoice failed', err.message);
      }
    }
    const count = store.paymentsForOrder(order.id).length;
    const invoice = await monobank.createInvoice({
      amount,
      reference: count ? `${order.order_number}-${count + 1}` : order.order_number,
      destination: `${kind === 'prepay' ? 'Передоплата за' : 'Оплата'} замовлення №${order.order_number}`,
      redirectUrl,
      webHookUrl: `${config.publicUrl}/mono/webhook`,
      validity: config.payValiditySeconds,
    });
    const id = store.insertPayment({
      orderId: order.id, invoiceId: invoice.invoiceId, amount, kind, url: invoice.pageUrl, createdBy: actor, createdAt: nowMs,
    });
    return { payment: store.getPayment(id), reused: false };
  }

  function postPaymentLink(order, payment, replyTo) {
    return telegram.sendText(buildPaymentMessage({
      orderNumber: order.order_number,
      amountCents: payment.amount,
      kind: payment.kind,
      url: payment.url,
      hours: config.payValiditySeconds / 3600,
      createdBy: payment.created_by,
      totalCents: order.data.totalCents,
      paidCents: store.paidTotal(order.id),
    }), { replyTo });
  }

  // Кнопки «💳 Передоплата» і «💳 Повна сума / Залишок»
  async function paymentLink(query, kind) {
    const message = query.message;
    const answer = (text) => telegram.answerCallback(query.id, text).catch(() => {});
    const order = store.findByMessageId(message.message_id);
    if (!monobank) { await answer('Оплата не налаштована'); return { ok: true }; }
    if (!order) { await answer('Замовлення не знайдено'); return { ok: true }; }
    if (!isFull(order)) { await answer('Оплата для цього магазину не підключена'); return { ok: true }; }

    const total = order.data.totalCents;
    const paid = store.paidTotal(order.id);
    let amount;
    if (kind === 'prepay') {
      amount = Math.min(config.prepayAmountUah * 100, total);
      if (paid >= amount) { await answer('Передоплата вже отримана'); return { ok: true }; }
    } else {
      amount = total - paid;
      if (amount <= 0) { await answer('Замовлення вже оплачено повністю'); return { ok: true }; }
    }

    try {
      // Одночасні натискання не створюють кілька рахунків: другий чекає на перший не буде, а отримає відмову
      const issued = await once('pay', order.id, () => issuePayment({ order, amount, kind, actor: actorName(query.from) }));
      if (!issued) { await answer('Посилання вже створюється, зачекайте секунду'); return { ok: true }; }
      await postPaymentLink(order, issued.payment, message.message_id);
      await answer(issued.reused ? 'Посилання вже було, надіслав ще раз' : 'Посилання створено');
    } catch (err) {
      log.error('payment link failed', err.message);
      await answer('Не вдалося створити посилання. Спробуйте ще раз');
    }
    return { ok: true };
  }

  // Кнопка «✏️ Інша сума»: бот просить менеджера відповісти сумою
  async function customAmountPrompt(query) {
    const message = query.message;
    const answer = (text) => telegram.answerCallback(query.id, text).catch(() => {});
    const order = store.findByMessageId(message.message_id);
    if (!monobank) { await answer('Оплата не налаштована'); return { ok: true }; }
    if (!order) { await answer('Замовлення не знайдено'); return { ok: true }; }
    if (!isFull(order)) { await answer('Оплата для цього магазину не підключена'); return { ok: true }; }
    try {
      const sent = await telegram.sendPrompt(buildAmountPrompt({
        orderNumber: order.order_number,
        userId: query.from?.id,
        userName: actorName(query.from),
        maxUah: config.payMaxAmountUah,
      }), { replyTo: message.message_id });
      store.insertPrompt({
        messageId: sent.message_id, orderId: order.id, userId: query.from?.id, createdAt: now().getTime(),
      });
      await answer('Введіть суму у відповідь на нове повідомлення');
    } catch (err) {
      log.error('amount prompt failed', err.message);
      await answer('Не вдалося. Спробуйте ще раз');
    }
    return { ok: true };
  }

  // Менеджер відповів на прохання числом: створюємо рахунок на цю суму
  async function amountReply(message) {
    if (!monobank || String(message.chat?.id) !== telegram.chatId || !message.reply_to_message) return { ok: true };
    const prompt = store.findPrompt(message.reply_to_message.message_id);
    if (!prompt) return { ok: true };

    const reply = (text) => telegram.sendText(text, { replyTo: message.message_id }).catch((e) => log.error('reply failed', e.message));
    const nowMs = now().getTime();
    if (nowMs - prompt.created_at > PROMPT_TTL_MS) {
      store.deletePrompt(prompt.message_id);
      await reply('Запит застарів. Натисніть «✏️ Інша сума» ще раз.');
      return { ok: true };
    }

    const amount = parseAmountKopecks(message.text);
    if (!amount) {
      await reply('Не вдалося розпізнати суму. Введіть число в гривнях, наприклад 1500 або 1499.50.');
      return { ok: true };
    }
    if (amount > config.payMaxAmountUah * 100) {
      await reply(`Сума завелика. Максимум ${config.payMaxAmountUah} ₴.`);
      return { ok: true };
    }

    const order = store.getOrder(prompt.order_id);
    if (!order) return { ok: true };
    try {
      const issued = await once('pay', order.id, () => issuePayment({ order, amount, kind: 'custom', actor: actorName(message.from) }));
      if (!issued) { await reply('Посилання вже створюється, зачекайте секунду і спробуйте ще раз.'); return { ok: true }; }
      store.deletePrompt(prompt.message_id);
      await postPaymentLink(order, issued.payment, order.tg_message_id || message.message_id);
    } catch (err) {
      log.error('custom payment failed', err.message);
      await reply('Не вдалося створити посилання. Спробуйте ще раз.');
    }
    return { ok: true };
  }

  /* ---------- ТТН Нової пошти ---------- */

  // Номер ТТН у KeyCRM: якщо з першого разу не вдалось, фонова черга дописує його пізніше
  async function syncTtnToCrm(orderId) {
    const order = store.getOrder(orderId);
    if (!keycrm || !order?.crm_order_id || !order.ttn_number) return false;
    if (!canRetry(`ttn:${order.id}`)) return false;
    try {
      await keycrm.setTrackingCode(order.crm_order_id, order.ttn_number);
      store.markTtnInCrm(order.id);
      retryState.delete(`ttn:${order.id}`);
      return true;
    } catch (err) {
      // KeyCRM відхиляє повторний запис трек-номера, якщо в замовленні він уже є (його міг додати менеджер вручну).
      // Без цього розбору запит повторювався б щоцикл і витрачав спільний ліміт KeyCRM на цьому замовленні вічно
      if ([400, 404, 422].includes(err.status)) {
        try {
          const state = await keycrm.getOrderState(order.crm_order_id);
          if (state.trackingCode) {
            store.markTtnInCrm(order.id);
            if (state.trackingCode !== order.ttn_number) log.error('keycrm tracking differs', `order ${order.order_number}: у KeyCRM інший номер ТТН`);
            return state.trackingCode === order.ttn_number;
          }
        } catch (inner) {
          // Замовлення видалили в KeyCRM: записувати номер нікуди
          if (inner.status === 404) { store.markTtnInCrm(order.id); return false; }
        }
      }
      log.error('keycrm tracking', err.message);
      retryFailed(`ttn:${order.id}`);
      return false;
    }
  }

  async function createTtn(query) {
    const message = query.message;
    const answer = (text) => telegram.answerCallback(query.id, text).catch(() => {});
    const noCod = query.data.startsWith('ttn0:');
    const senderPays = query.data.endsWith(':s');
    const order = store.getOrder(Number(query.data.slice(query.data.indexOf(':') + 1).replace(/:s$/, '')));
    if (!ttnService) { await answer('Нова пошта не налаштована'); return { ok: true }; }
    if (!order) { await answer('Замовлення не знайдено'); return { ok: true }; }
    if (!isFull(order)) { await answer('ТТН для цього магазину створюйте в KeyCRM'); return { ok: true }; }
    if (order.ttn_number) { await answer(`ТТН уже створено: ${order.ttn_number}`); return { ok: true }; }

    const ran = await once('ttn', order.id, async () => {
      // Поки чекали на чергу, ТТН могли створити в іншому запиті
      if (store.getOrder(order.id).ttn_number) { await answer('ТТН уже створено'); return true; }
      const replyTo = order.tg_message_id || message.message_id;
      // Попередня спроба обірвалась без відповіді Нової пошти: накладна могла бути створена, тож другу без підтвердження не робимо
      if (store.getMeta(`ttn_ambiguous:${order.id}`) && !query.confirmed) {
        await telegram.sendText(buildTtnFailedMessage(order.order_number, 'Попередня спроба створити ТТН не отримала відповіді від Нової пошти. Перевірте кабінет Нової пошти: можливо, накладна вже є.'), { replyTo, replyMarkup: ttnAmbiguousKeyboard(order.id) }).catch(() => {});
        await answer('Спершу перевірте кабінет Нової пошти');
        return true;
      }
      let ttn;
      try {
        ttn = await ttnService.create({ order, paidCents: store.paidTotal(order.id), noCod, senderPays });
        store.setTtn(order.id, ttn.number, ttn.ref);
        store.deleteMeta(`ttn_ambiguous:${order.id}`);
      } catch (err) {
        log.error('ttn failed', err.message);
        if (err.code === 'ambiguous') {
          store.setMeta(`ttn_ambiguous:${order.id}`, now().getTime());
          await telegram.sendText(buildTtnFailedMessage(order.order_number, err.message), { replyTo, replyMarkup: ttnAmbiguousKeyboard(order.id) }).catch(() => {});
          await answer('Перевірте кабінет Нової пошти');
          return true;
        }
        // Кнопки залежать від причини: післяплата недоступна → «без післяплати»; поштомат → «доставку оплачує відправник»
        const unpaid = store.paidTotal(order.id) < order.data.totalCents;
        const flags = { senderPays };
        let replyMarkup;
        if (err.code === 'postomat_payer') replyMarkup = ttnSenderPaysKeyboard(order.id, { noCod });
        else if ((err.code === 'cod_unavailable' || /післяплат|контроль оплати/i.test(err.message)) && unpaid) replyMarkup = ttnNoCodKeyboard(order.id, flags);
        await telegram.sendText(buildTtnFailedMessage(order.order_number, err.message), { replyTo, replyMarkup }).catch(() => {});
        await answer('Не вдалося створити ТТН');
        return true;
      }
      // Далі ТТН уже існує: збій повідомлення чи KeyCRM не має виглядати як «не вдалося створити»
      try {
        const tracked = await syncTtnToCrm(order.id);
        let statusFailed = false;
        if (keycrm && order.crm_order_id && config.keycrmTtnStatusId) {
          await keycrm.setStatusId(order.crm_order_id, config.keycrmTtnStatusId).catch((e) => {
            statusFailed = true;
            log.error('keycrm ttn status', e.message);
          });
        }
        await telegram.clearButtons(message.message_id).catch(() => {});
        await telegram.sendText(buildTtnMessage({
          orderNumber: order.order_number,
          number: ttn.number,
          codUah: ttn.codUah,
          costUah: ttn.costUah,
          unpaidUah: ttn.unpaidUah,
          deliveryUah: ttn.deliveryUah,
          senderPays: ttn.senderPays,
          warnings: ttn.warnings,
          address: describeDelivery(order.data.delivery).join('\n'),
          tracked,
          statusFailed,
          brand: order.data.brandName || undefined,
        }), { replyTo });
      } catch (err) {
        log.error('ttn notice failed', err.message);
      }
      await answer('ТТН створено');
      return true;
    });
    if (!ran) await answer('ТТН уже створюється, зачекайте');
    return { ok: true };
  }

  // Вебхук банку: підпис обовʼязково перевіряється, інакше будь-хто міг би «оплатити» замовлення
  async function monoWebhook(req) {
    if (!monobank) throw new HttpError(404, 'not_found', 'Not found');
    // Підпис рахується від точних байтів тіла (як у офіційному прикладі), а не від рядка після декодування
    const rawBytes = await readBuffer(req);
    const raw = rawBytes.toString('utf8');
    const signature = req.headers['x-sign'];
    if (!signature || !(await monobank.verifyWebhook(rawBytes, signature))) {
      log.error('bad monobank signature');
      throw new HttpError(401, 'unauthorized', 'Unauthorized');
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'bad_request', 'Bad request');
    }

    return applyInvoiceUpdate(body);
  }

  // Однакова обробка для вебхука й для фонової звірки: статус рахунку → оплата, повідомлення, KeyCRM
  async function applyInvoiceUpdate(body) {
    // Тіло має бути обʼєктом із рядковим invoiceId, інакше це не повідомлення про наш рахунок
    if (!body || typeof body !== 'object' || typeof body.invoiceId !== 'string') return { ok: true };
    const payment = store.findPaymentByInvoice(body.invoiceId);
    if (!payment) return { ok: true };
    const status = String(body.status);
    const modified = Date.parse(body.modifiedDate) || 0;
    // Банк може повторювати й переставляти вебхуки: старіше за вже оброблене повідомлення ігноруємо
    if (modified && payment.modified_at && modified < payment.modified_at) return { ok: true };
    // Оплата вже була успішною, але банк повідомляє меншу «фінальну» суму: це часткове повернення коштів
    if (payment.status === 'success' && status === 'success' && Number.isInteger(body.finalAmount)
      && body.finalAmount !== (payment.final_amount ?? payment.amount)) {
      const order = store.getOrder(payment.order_id);
      store.setFinalAmount(payment.id, body.finalAmount);
      store.setPaymentStatus(payment.id, 'success', null, modified || null);
      await telegram.sendText(buildPartialRefundMessage(order.order_number, payment.amount, body.finalAmount, !!payment.crm_synced), { replyTo: order.tg_message_id || undefined })
        .catch((e) => log.error('refund notice failed', e.message));
      return { ok: true };
    }
    if (payment.status === status) return { ok: true };
    // Запізніле «processing» не скасовує вже отриману оплату; повернення коштів остаточне
    if (payment.status === 'success' && status !== 'reversed') return { ok: true };
    if (payment.status === 'reversed') return { ok: true };

    const order = store.getOrder(payment.order_id);
    const replyTo = order.tg_message_id || undefined;
    store.setPaymentStatus(payment.id, status, status === 'success' ? now().getTime() : null, modified || null);
    if (status === 'success' && Number.isInteger(body.finalAmount)) store.setFinalAmount(payment.id, body.finalAmount);
    if (status === 'success') {
      await telegram.sendText(buildPaidMessage({
        orderNumber: order.order_number,
        amountCents: payment.amount,
        kind: payment.kind,
        totalCents: order.data.totalCents,
        paidCents: store.paidTotal(order.id),
        method: order.data.delivery?.method || '',
      }), {
        replyTo,
        replyMarkup: ttnService && order.data.delivery?.method && !order.ttn_number ? ttnKeyboard(order.id) : undefined,
      }).catch((e) => log.error('paid notice failed', e.message));
      // Банк повідомив іншу суму, ніж у нашому рахунку: це треба перевірити людині
      if (Number.isInteger(body.finalAmount) && body.finalAmount !== payment.amount) {
        await telegram.sendText(buildAmountMismatchMessage(order.order_number, payment.amount, body.finalAmount), { replyTo })
          .catch((e) => log.error('mismatch notice failed', e.message));
      }
      if (payment.created_by === SITE_PAYER) store.funnelHit(dateKey(now(), config.timezone), order.data.shop || 'main', 'st_paid');
      await syncCrmPayment(payment, order);
    } else if (status === 'reversed') {
      await telegram.sendText(buildReversedMessage(order.order_number, payment.amount, !!payment.crm_synced), { replyTo })
        .catch((e) => log.error('reversed notice failed', e.message));
    } else if (status === 'failure') {
      await telegram.sendText(buildPayFailedMessage(order.order_number, body.failureReason), { replyTo }).catch((e) => log.error('pay failed notice failed', e.message));
    }
    return { ok: true };
  }

  /* ---------- Фонова робота ---------- */

  // Вебхук банку може не дійти (перезапуск сервера, збій): раз на кілька хвилин перевіряємо ще не завершені рахунки
  async function reconcilePayments() {
    if (!monobank) return;
    const nowMs = now().getTime();
    for (const payment of store.pollablePayments(nowMs, config.payValiditySeconds * 1000)) {
      store.markPolled(payment.id, nowMs);
      try {
        const status = await monobank.invoiceStatus(payment.invoice_id);
        await applyInvoiceUpdate({ ...status, invoiceId: payment.invoice_id });
      } catch (err) {
        log.error('invoice status poll failed', err.message);
      }
    }
  }

  async function sendReminders(date) {
    const nowMs = date.getTime();
    if (!isWorkingTime(date, config)) return;
    for (const order of store.reminderCandidates(config.reminderMax, config.remindersFrom || 0)) {
      const start = effectiveStart(order.created_at, config);
      const due = start + (config.reminderMinutes + order.reminders * config.reminderRepeatMinutes) * 60_000;
      if (nowMs < due) continue;
      const waiting = Math.round((nowMs - start) / 60_000);
      try {
        await telegram.sendText(buildReminder(order.order_number, waiting), { replyTo: order.tg_message_id || undefined });
        store.markReminded(order.id, nowMs);
      } catch (err) {
        log.error('reminder failed', err.message);
      }
    }
  }

  // Рахунок виставили, а клієнт не оплатив: одне нагадування менеджеру з готовим текстом (лише в робочий час)
  async function sendUnpaidReminders(date) {
    const hours = config.payReminderHours ?? 3;
    if (!monobank || !(hours > 0) || !isWorkingTime(date, config)) return;
    const nowMs = date.getTime();
    for (const payment of store.unpaidToRemind(nowMs - hours * 3600e3, nowMs - config.payValiditySeconds * 1000)) {
      const order = store.getOrder(payment.order_id);
      if (!order) continue;
      try {
        await telegram.sendText(buildUnpaidReminder({
          orderNumber: order.order_number, amountCents: payment.amount, kind: payment.kind, url: payment.url,
          hours: Math.max(Math.floor((nowMs - payment.created_at) / 3600e3), 1),
        }), { replyTo: order.tg_message_id || undefined });
        store.markPaymentReminded(payment.id, nowMs);
      } catch (err) {
        log.error('unpaid reminder failed', err.message);
      }
    }
  }

  // Опитування НП: коли посилка у відділенні (код 7/8) і за добу до платного зберігання, нагадуємо менеджеру
  // Код 3 («номер не знайдено») не кінцевий: щойно створену накладну Нова пошта інколи ще не бачить
  const NP_FINAL_CODES = ['2', '9', '10', '11', '102', '103', '105', '106'];
  const NP_TRACK_MAX_AGE_MS = 60 * 24 * 3600e3;
  const NP_AT_BRANCH = ['7', '8'];
  const NP_RECEIVED = ['9', '10', '11'];
  const TRACK_EVERY_MS = 30 * 60_000;
  async function trackParcels(date) {
    if (!novaPoshta) return;
    const nowMs = date.getTime();
    if (nowMs - Number(store.getMeta('np_track_at') || 0) < TRACK_EVERY_MS) return;
    const orders = store.ttnTrackable(NP_FINAL_CODES, nowMs - NP_TRACK_MAX_AGE_MS, Math.min(Math.max(config.npTrackBatch ?? 100, 1), 100));
    store.setMeta('np_track_at', nowMs);
    if (!orders.length) return;
    for (const o of orders) store.touchNpPolled(o.id, nowMs);
    const byTtn = new Map(orders.map((o) => [String(o.ttn_number), o]));
    const rows = await novaPoshta.trackDocuments(orders.map((o) => ({ number: o.ttn_number, phone: String(o.data.phone || '').replace(/\D/g, '') })));
    const today = dateKey(date, config.timezone);
    const tomorrow = dateKey(new Date(nowMs + 24 * 3600e3), config.timezone);
    for (const row of rows) {
      const order = byTtn.get(String(row.Number));
      if (!order) continue;
      const code = String(row.StatusCode ?? '').trim();
      const paidFrom = npDateKey(row.DatePayedKeeping);
      const justReceived = NP_RECEIVED.includes(code) && !NP_RECEIVED.includes(order.np_status_code || '');
      if (code !== (order.np_status_code || '') || paidFrom !== (order.np_paid_from || '')) store.setNpTracking(order.id, code, paidFrom);
      // Клієнт забрав посилку: менеджеру готовий текст із проханням про відгук (один раз, у момент зміни статусу)
      if (justReceived && config.reviewAsk !== false) {
        await telegram.sendText(buildReceivedMessage({
          orderNumber: order.order_number, name: [order.data.name, order.data.surname].filter(Boolean).join(' '),
          brand: order.data.brandName || undefined,
        }), { replyTo: order.tg_message_id || undefined }).catch((err) => log.error('review ask failed', err.message));
      }
      if (NP_AT_BRANCH.includes(code) && paidFrom && paidFrom <= tomorrow && !order.np_storage_notified) {
        try {
          await telegram.sendText(buildStorageReminder({
            orderNumber: order.order_number, ttn: order.ttn_number, paidFromKey: paidFrom, todayKey: today,
            name: [order.data.name, order.data.surname].filter(Boolean).join(' '), phone: order.data.phone,
            brand: order.data.brandName || undefined,
          }), { replyTo: order.tg_message_id || undefined });
          store.markStorageNotified(order.id);
        } catch (err) {
          log.error('storage reminder failed', err.message);
        }
      }
    }
  }

  async function sendWeeklyReport(date) {
    if (isoWeekday(date, config.timezone) !== config.reportDay) return;
    if (hourOf(date, config.timezone) < config.reportHour) return;
    const key = dateKey(date, config.timezone);
    if (store.getMeta('last_report') === key) return;
    const to = date.getTime();
    const from = to - 7 * 24 * 3600e3;
    const text = buildWeeklyReport(store.ordersSince(from), {
      from,
      to,
      timezone: config.timezone,
      currency: config.currency,
      payments: store.paidSince(from),
      funnel: store.funnelSince(dateKey(new Date(from), config.timezone)),
      demand: store.demandSince(dateKey(new Date(from), config.timezone)),
      ab: experiments.enabled ? experiments.summary() : [],
      startOf: (o) => effectiveStart(o.created_at, config),
    });
    try {
      await telegram.sendText(text);
      store.setMeta('last_report', key);
    } catch (err) {
      log.error('weekly report failed', err.message);
    }
  }

  const DAY_MS = 24 * 3600e3;
  function dailyDigestText(date) {
    const nowMs = date.getTime();
    return buildDailyDigest({
      orders: store.ordersSince(nowMs - DAY_MS),
      payments: store.paidSince(nowMs - DAY_MS),
      counts: {
        ...store.digestCounts({
          since: nowMs - 30 * DAY_MS,
          // «Оплачено без ТТН» має сенс лише для свіжих замовлень: старі давно відправлені поза ботом
          ttnSince: nowMs - 14 * DAY_MS,
          payValidSince: nowMs - config.payValiditySeconds * 1000,
          storageBy: dateKey(new Date(nowMs + DAY_MS), config.timezone),
        }),
        // Свіжі замовлення ще в дорозі до KeyCRM, тому рахуємо лише ті, що чекають понад 10 хвилин
        crmStuck: keycrm ? store.crmStuck(nowMs - 30 * DAY_MS, nowMs - 10 * 60_000) : null,
      },
      currency: config.currency,
      dayLabel: formatDayMonth(date, config.timezone),
    });
  }

  // Раз на день у вікні 4 години від DIGEST_HOUR: після перезапуску ввечері зведення вже не шлемо
  async function sendDailyDigest(date) {
    if (config.digestEnabled === false) return;
    const hour = hourOf(date, config.timezone);
    const from = config.digestHour ?? 9;
    if (hour < from || hour >= from + 4) return;
    const key = dateKey(date, config.timezone);
    if (store.getMeta('last_digest') === key) return;
    try {
      await telegram.sendText(dailyDigestText(date));
      store.setMeta('last_digest', key);
    } catch (err) {
      log.error('daily digest failed', err.message);
    }
  }

  // Фонова робота двома окремими смугами, щоб повільні зовнішні сервіси (Meta, Google, KeyCRM, Нова пошта, копії бази)
  // не гальмували критичне: доставку замовлень у Telegram, оплати, статуси, нагадування.
  // Кожен етап виконується окремо: збій одного не зупиняє решту.
  async function runStages(stages) {
    for (const [name, run] of stages) {
      try {
        await run();
      } catch (err) {
        log.error(`tick stage ${name} failed`, err.message);
      }
    }
  }

  // Смуга 1: повторні відправки, оплати, статуси, нагадування, тижневий звіт
  function tickCore() {
    const date = now();
    return runStages([
      ['telegram', async () => { for (const order of store.telegramDue(date.getTime())) await deliverTelegram(order); }],
      ['crm', async () => { for (const order of store.crmDue(date.getTime())) await deliverCrm(order); }],
      ['mono', () => reconcilePayments()],
      ['payments', async () => { for (const payment of store.unsyncedPayments()) await syncCrmPayment(payment, store.getOrder(payment.order_id)); }],
      ['statuses', () => syncStatuses()],
      ['ttn', async () => { for (const order of store.ttnNotInCrm()) await syncTtnToCrm(order.id); }],
      ['prompts', async () => store.pruneOldPrompts(date.getTime() - PROMPT_TTL_MS)],
      ['reminders', () => sendReminders(date)],
      ['unpaid', () => sendUnpaidReminders(date)],
      ['report', () => sendWeeklyReport(date)],
      ['digest', () => sendDailyDigest(date)],
    ]);
  }

  // Смуга 2: покупки для реклами, сертифікати, відстеження посилок, A/B-тести, резервна копія
  function tickSlow() {
    const date = now();
    return runStages([
      ['conversions', () => conversions.tick()],
      ['certificates', () => certificates.tick()],
      ['parcels', () => trackParcels(date)],
      ['experiments', () => experiments.tick()],
      ['backup', () => backup.run()],
      ['designs', async () => { designs.prune(); }],
    ]);
  }

  async function tick() {
    await tickCore();
    await tickSlow();
  }

  /* ---------- HTTP ---------- */

  function status() {
    try {
      store.ping();
    } catch (err) {
      return { code: 503, body: { ok: false, db: false, error: err.message } };
    }
    const nowMs = now().getTime();
    const counts = store.counts();
    const oldest = store.oldestPendingTelegram();
    const stuckSeconds = oldest ? Math.round((nowMs - oldest) / 1000) : 0;
    // 503, якщо замовлення застрягло в черзі: моніторинг одразу сповістить
    const ok = stuckSeconds < STUCK_ALERT_SEC;
    const purchases = conversions.enabled
      ? { purchases: store.conversionCounts(), conversions: conversions.diagnostics() }
      : {};
    const tests = experiments.enabled ? { experiments: experiments.summary() } : {};
    return { code: ok ? 200 : 503, body: { ok, db: true, ...counts, stuck_seconds: stuckSeconds, ...purchases, ...tests } };
  }

  // Сторінка-перехідник: Telegram дозволяє лише https-посилання, а вона відкриває Viber
  function viberPage(digits) {
    const link = viberLink(digits);
    return `<!doctype html>
<html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Відкриваємо Viber</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif;background:#fff;color:#111;text-align:center}
main{padding:24px;max-width:360px}a.b{display:block;margin:20px 0 12px;padding:16px;border-radius:999px;background:#111;color:#fff;text-decoration:none;font-weight:600}
p{margin:8px 0;color:#555}</style></head>
<body><main><h1 style="font-size:20px">Відкриваємо Viber…</h1>
<a class="b" href="${link}">Відкрити чат у Viber</a>
<p>Якщо Viber не відкрився, натисніть кнопку вище.</p>
<p>Номер клієнта: <b>+${digits}</b></p></main>
<script>setTimeout(function(){location.href=${JSON.stringify(link)};},150);</script></body></html>`;
  }

  /* ---------- Нова пошта: підказки міст, відділень, вулиць ---------- */

  const npCache = new Map();
  const NP_CACHE_TTL_MS = 10 * 60 * 1000;
  const NP_CACHE_MAX = 500;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Однакові запити (наприклад, «Київ») не навантажують API Нової пошти щоразу
  async function cached(key, loader) {
    const hit = npCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = await loader();
    if (npCache.size >= NP_CACHE_MAX) npCache.delete(npCache.keys().next().value);
    npCache.set(key, { value, expires: Date.now() + NP_CACHE_TTL_MS });
    return value;
  }

  // Підбір розміру за історією: GET /proxy/size?height=&weight=&handle=&title=&sizes=S,M,L
  function sizeSuggestion(req, url) {
    const shop = authorizeProxy(url);
    if (!store.takeHit(`size:${clientIp(req)}`, 120, 60_000, now().getTime())) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    const height = Math.round(Number(url.searchParams.get('height')));
    const weight = Math.round(Number(url.searchParams.get('weight')));
    if (!(height >= 120 && height <= 220 && weight >= 30 && weight <= 200)) return { ok: true, size: null };
    const found = sizeAdvisor.recommend({
      shopKey: shop.key,
      height,
      weight,
      handle: (url.searchParams.get('handle') || '').slice(0, 255),
      title: (url.searchParams.get('title') || '').slice(0, 200),
      available: (url.searchParams.get('sizes') || '').split(',').map((v) => v.trim()).filter(Boolean).slice(0, 20),
    });
    return { ok: true, ...(found || { size: null }) };
  }

  // Воронка форми: POST /proxy/event {event}; рахуємо лише кількість за день, без даних відвідувача
  async function funnelEvent(req, url) {
    const shop = authorizeProxy(url);
    if (!store.takeHit(`event:${clientIp(req)}`, 120, 60_000, now().getTime())) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    const body = await readJson(req, 1024);
    const event = String(body?.event ?? '');
    const day = dateKey(now(), config.timezone);
    if (FUNNEL_EVENTS.includes(event) || STUDIO_EVENTS.includes(event)) store.funnelHit(day, shop.key, event);
    // Натиснули на варіант, якого немає в наявності: лише назва товару й варіанта, обрізані й без керівних символів
    if (event === 'soldout') {
      const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
      const product = clean(body.product, 120);
      const variant = clean(body.variant, 60);
      if (product && variant) store.demandHit(day, shop.key, product, variant);
    }
    return { ok: true };
  }

  // Варіанти A/B-тестів для відвідувача: GET /proxy/ab?vid=...
  function abAssign(req, url) {
    authorizeProxy(url);
    if (!store.takeHit(`ab:${clientIp(req)}`, 30, 60_000, now().getTime())) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    return { ok: true, variants: experiments.assign(url.searchParams.get('vid') || '') };
  }

  // «Ваш розмір, як минулого разу»: лише розміри куплених і не повернутих речей цього номера, суворий ліміт запитів
  async function lastSizes(req, url) {
    const shop = authorizeProxy(url);
    const at = now().getTime();
    if (!store.takeHit(`lastsize:${clientIp(req)}`, 10, 10 * 60_000, at)) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    // Загальна стеля на всіх: перебір чужих номерів з багатьох адрес не має виявляти, хто з номерів купував
    if (!store.takeHit('lastsize:all', 300, 60 * 60_000, at)) throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    const phone = normalizePhone(String((await readJson(req))?.phone ?? ''));
    if (!phone) return { ok: true, sizes: {} };
    return { ok: true, sizes: sizeAdvisor.lastSizes({ shopKey: shop.key, phone }) };
  }

  async function novaPoshtaLookup(req, url, kind) {
    // Запит має прийти через App Proxy свого магазину
    if (!proxyShop(url)) {
      throw new HttpError(401, 'unauthorized', 'Недійсний підпис');
    }
    if (!novaPoshta) throw new HttpError(503, 'np_disabled', 'Нова пошта не підключена');
    if (!store.takeHit(`np:${clientIp(req)}`, 600, 60_000, now().getTime())) {
      log.error('np lookups rate limited by ip', clientIp(req));
      throw new HttpError(429, 'rate_limited', 'Забагато запитів');
    }

    const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
    const settlement = url.searchParams.get('settlement') || '';
    try {
      if (kind === 'cities') {
        if (q.length < 2) return { ok: true, items: [] };
        return { ok: true, items: await cached(`c:${q.toLowerCase()}`, () => novaPoshta.searchCities(q)) };
      }
      if (!UUID.test(settlement)) throw new HttpError(422, 'bad_request', 'Оберіть місто');
      if (kind === 'points') {
        const pointKind = url.searchParams.get('kind') === 'postomat' ? 'postomat' : 'warehouse';
        // «Поруч зі мною»: координати користувача лише для сортування, нічого не зберігаємо й не кешуємо
        const lat = Number(url.searchParams.get('lat'));
        const lon = Number(url.searchParams.get('lon'));
        if (url.searchParams.has('lat') && url.searchParams.has('lon')) {
          if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new HttpError(422, 'bad_request', 'Некоректні координати');
          return { ok: true, items: await novaPoshta.searchPoints({ settlement, query: '', kind: pointKind, near: { lat, lon } }) };
        }
        return {
          ok: true,
          items: await cached(`p:${pointKind}:${settlement}:${q.toLowerCase()}`,
            () => novaPoshta.searchPoints({ settlement, query: q, kind: pointKind })),
        };
      }
      if (q.length < 2) return { ok: true, items: [] };
      return {
        ok: true,
        items: await cached(`s:${settlement}:${q.toLowerCase()}`, () => novaPoshta.searchStreets({ settlement, query: q })),
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      log.error('nova poshta lookup failed', err.message);
      throw new HttpError(502, 'upstream', 'Нова пошта недоступна');
    }
  }

  // Службові параметри App Proxy, які не треба передавати далі
  const PROXY_PARAMS = new Set(['shop', 'logged_in_customer_id', 'path_prefix', 'timestamp', 'signature']);
  // /proxy/go — адреса GetCheckout за доменом myshopify; /proxy/go/<домен> — за доменом магазину
  // (у Monoclo оформлення живе на get-checkout.com/monoclo.com.ua/). Дозволені лише ці два варіанти.
  // Відхилений перехід лишає слід у логах (без самого токена кошика): інакше клієнт мовчки повертається в кошик,
  // і ніхто не бачить, що GetCheckout змінив формат посилки. Не більше 20 записів за 10 хв
  function logRedirectRejected(reason, detail) {
    if (store.takeHit('go-rejected-log', 20, 10 * 60_000, now().getTime())) log.error('checkout redirect rejected', reason, detail);
  }

  function checkoutRedirect(url, segment) {
    const shopParam = url.searchParams.get('shop');
    const s = shops.find((x) => x.shop === shopParam);
    const cart = url.searchParams.get('cart') || '';
    if (!s) { logRedirectRejected('unknown shop', String(shopParam).slice(0, 60)); return null; }
    // Токен кошика GetCheckout: літери, цифри, «_» і «-», необов'язково з «?key=…». Лише безпечні символи (жодних «/», «:», пробілів),
    // тож відкритого редиректу немає: хост і шлях призначення фіксовані
    if (!/^[A-Za-z0-9_-]{6,128}(\?key=[A-Za-z0-9_-]{4,128})?$/.test(cart)) {
      logRedirectRejected('cart format', `довжина ${cart.length}, символи: ${[...new Set(cart.replace(/[A-Za-z0-9]/g, 'x'))].join('').slice(0, 20)}`);
      return null;
    }
    let storeHost = '';
    try { storeHost = new URL(s.storeOrigin).host; } catch {}
    const path = segment || s.shop;
    if (path !== s.shop && path !== storeHost) { logRedirectRejected('path', String(path).slice(0, 80)); return null; }
    const target = new URL(`https://get-checkout.com/${path}/`);
    for (const [k, v] of url.searchParams) {
      if (!PROXY_PARAMS.has(k) && k.length <= 40 && v.length <= 300) target.searchParams.append(k, v);
    }
    return target.toString();
  }

  // Доступ до CSV покупок (логін і пароль): не більше 60 спроб за 10 хв з адреси, щоб пароль не підбирали
  function feedAccess(req) {
    const c = config.conversions;
    if (!conversions.enabled || !c?.gadsFeedPassword) return 'off';
    if (!store.takeHit(`feed:${clientIp(req)}`, 60, 10 * 60_000, now().getTime())) return 'limited';
    const [scheme, encoded] = String(req.headers.authorization || '').split(' ');
    const [user, ...pass] = Buffer.from(encoded || '', 'base64').toString('utf8').split(':');
    return scheme === 'Basic' && safeEqual(user, c.gadsFeedUser) && safeEqual(pass.join(':'), c.gadsFeedPassword) ? 'ok' : 'denied';
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true });
      const viber = req.method === 'GET' && /^\/viber\/(\d{8,15})$/.exec(url.pathname);
      if (viber) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(viberPage(viber[1]));
      }
      if (req.method === 'GET' && url.pathname === '/api/certificates') {
        // Бот покупців забирає код електронного сертифіката, щоб надіслати його сам. Без токена — як неіснуючий шлях
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!config.certApiToken || !token || !safeEqual(token, config.certApiToken)) return send(404, { error: 'not found' });
        const orderId = Number(url.searchParams.get('crm_order'));
        if (!Number.isInteger(orderId) || orderId <= 0) return send(400, { error: 'crm_order' });
        return send(200, { certificates: certificates.forOrder(orderId) });
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const { code, body } = status();
        return send(code, body);
      }
      // Перехід в оформлення GetCheckout через адресу самого магазину (/apps/quick-order/go):
      // Shopify не показує вікно «Are you sure you want to leave…» для переходів у межах магазину,
      // а редирект сервера вже не є «посиланням на інший сайт». Хост призначення фіксований — відкритого редиректу немає.
      const go = req.method === 'GET' && /^\/proxy\/go(?:\/([a-z0-9.-]{3,100}))?\/?$/i.exec(url.pathname);
      if (go) {
        const target = checkoutRedirect(url, go[1] && go[1].toLowerCase());
        if (!target) {
          res.writeHead(302, { location: '/cart', 'cache-control': 'no-store' });
          return res.end();
        }
        // Не 302: App Proxy Shopify розкодовує Location, і GetCheckout тоді не читає токен кошика.
        // Сторінка без скриптів Shopify сама переходить на точну адресу.
        const js = JSON.stringify(target).replace(/</g, '\\u003c');
        const attr = target.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
        return res.end(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Оформлення замовлення…</title><script>location.replace(${js})</script><noscript><meta http-equiv="refresh" content="0;url=${attr}"></noscript><a href="${attr}" style="font:16px sans-serif">Перейти до оформлення</a>`);
      }
      const np = req.method === 'GET' && /^\/proxy\/np\/(cities|points|streets)$/.exec(url.pathname);
      if (np) return send(200, await novaPoshtaLookup(req, url, np[1]));
      // Друга адреса того самого файлу: Менеджер даних Google Ads запам'ятовує заголовок за адресою,
      // тож нова адреса змушує його прочитати колонки наново
      if (req.method === 'GET' && (url.pathname === '/conversions/google-ads.csv' || url.pathname === '/conversions/quick-order-purchases.csv')) {
        const feed = feedAccess(req);
        if (feed === 'off') return send(404, { ok: false, code: 'not_found' });
        if (feed === 'limited') return send(429, { ok: false, code: 'rate_limited' });
        if (feed === 'denied') {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="conversions"', 'cache-control': 'no-store' });
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(conversions.googleAdsCsv(url.searchParams.get('format') === 'legacy' ? 'legacy' : 'data_manager'));
      }
      // Звірка для таргетолога: усі покупки, передані в Meta (той самий логін і пароль, що й у файлу Google Ads).
      // ?from=YYYY-MM-DD — з якої дати за Києвом (початок дня з запасом до години взимку), без параметра — усе
      if (req.method === 'GET' && url.pathname === '/conversions/meta-purchases.csv') {
        const feed = feedAccess(req);
        if (feed === 'off') return send(404, { ok: false, code: 'not_found' });
        if (feed === 'limited') return send(429, { ok: false, code: 'rate_limited' });
        if (feed === 'denied') {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="conversions"', 'cache-control': 'no-store' });
          return res.end();
        }
        const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from') || '') ? Date.parse(`${url.searchParams.get('from')}T00:00:00Z`) - 3 * 3600e3 : 0;
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="monoclo-meta-purchases.csv"',
          'cache-control': 'no-store',
        });
        return res.end(conversions.metaPurchasesCsv(Number.isFinite(from) ? from : 0));
      }
      if (req.method === 'GET' && url.pathname === '/proxy/ab') return send(200, abAssign(req, url));
      if (req.method === 'GET' && url.pathname === '/proxy/size') return send(200, sizeSuggestion(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/event') return send(200, await funnelEvent(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/lastsize') return send(200, await lastSizes(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/submit') return send(200, await submit(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/custom') return send(200, await submitCustom(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/custom/pay') return send(200, await payCustom(req, url));
      if (req.method === 'GET' && url.pathname === '/proxy/custom/pay') return send(200, customPayStatus(req, url));
      if (req.method === 'GET' && url.pathname === '/proxy/sketch') { sketchHit(url, req, 'sketch', 120); return send(200, sketches.view(url.searchParams.get('t'))); }
      if (req.method === 'POST' && url.pathname === '/proxy/sketch') return send(200, await sketchAnswer(req, url));
      if (req.method === 'POST' && url.pathname === '/proxy/sketch/pay') return send(200, await sketchPay(req, url));
      if (req.method === 'GET' && url.pathname === '/proxy/sketch/file') return await sketchFile(req, res, url);
      if (req.method === 'GET' && url.pathname === '/proxy/studio') { const shop = authorizeProxy(url); return send(200, { ok: true, pay: Boolean(monobank) && shop.full !== false }); }
      if (req.method === 'POST' && url.pathname === '/proxy/bg-token') return send(200, bgToken(req, url));
      if (req.method === 'GET' && url.pathname === '/bg-key') return send(200, bgTokens.publicKey());
      if (req.method === 'POST' && url.pathname === '/proxy/custom/photo') return send(200, await submitCustomPhoto(req, url));
      if (req.method === 'POST' && /^\/proxy\/design(\/print)?(\/part)?$/.test(url.pathname)) return send(200, await designRequest(req, url));
      if (req.method === 'GET' && url.pathname === '/proxy/design') { authorizeProxy(url); return send(200, designs.open(url.searchParams.get('id'))); }
      if (req.method === 'GET' && url.pathname === '/proxy/design/file') { authorizeProxy(url); return sendDesignFile(res, url.searchParams.get('id'), url.searchParams.get('f')); }
      const maket = req.method === 'GET' && /^\/d\/([A-Za-z0-9]{12})(?:\/([a-z0-9]{2,5}))?$/.exec(url.pathname);
      const printOf = req.method === 'GET' && /^\/d\/([A-Za-z0-9]{12})\/print\.json$/.exec(url.pathname);
      if (printOf) return send(200, designs.printInfo(printOf[1]));
      if (maket?.[2]) return sendDesignFile(res, maket[1], maket[2]);
      if (maket) {
        const html = designs.page(maket[1], url.searchParams.get('k') || '');
        res.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
        return res.end(html || '<!doctype html><meta charset="utf-8"><p>Макет не знайдено або його термін минув.</p>');
      }
      if (req.method === 'POST' && url.pathname === '/telegram/webhook') return send(200, await telegramWebhook(req));
      if (req.method === 'POST' && url.pathname === '/mono/webhook') return send(200, await monoWebhook(req));
      return send(404, { ok: false, code: 'not_found' });
    } catch (err) {
      if (err instanceof HttpError || err instanceof DesignError || err instanceof SketchError) {
        return send(err.status, { ok: false, code: err.code, message: err.message, field: err.field });
      }
      log.error('unhandled', err);
      return send(500, { ok: false, code: 'internal', message: 'Щось пішло не так. Спробуйте ще раз' });
    }
  }

  return { handle, tick, tickCore, tickSlow, telegram, keycrm };
}
