// Заявка «Свій принт» з лендингу /pages/svii-prynt (форма-бриф).
// Товару в магазині для неї немає (виріб друкується під замовлення), тому ціна береться з цієї таблиці на сервері,
// а не з форми. Змінити ціни без деплою: змінна CUSTOM_PRINT_PRICES (JSON у гривнях, напр. {"tee":1450,"hoodie":2450}).
// variantId/productId - товар «Власний принт MONOCLO» (vlasnyi-print-zamovlennia), щоб у звітах і рекламі покупка
// мала стабільний ідентифікатор.
import { cleanAds, normalizeName, normalizePhone } from './validate.js';
import { normalizeCode } from './certificates.js';

export const CUSTOM_PRODUCT_ID = '15443984875741';

export const CUSTOM_ITEMS = {
  tee: { label: 'Футболка', priceUah: 1450, variantId: '68257292550365', sized: true },
  hoodie: { label: 'Худі', priceUah: 2450, variantId: '68257292583133', sized: true },
  zip: { label: 'Зіп-худі на флісі', priceUah: 2750, variantId: '68690119295197', sized: true },
  kids: { label: 'Футболка дитяча', priceUah: 950, variantId: '68257292615901', sized: true },
  a3: { label: 'Постер A3 (30×40 см)', priceUah: 1350, variantId: '68257292648669', sized: false },
  a2: { label: 'Постер A2 (42×59,5 см)', priceUah: 1550, variantId: '68257292681437', sized: false },
};

export const MAX_PHOTOS = 5;
export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

// Тип файлу за першими байтами (не довіряємо назві чи MIME з браузера)
export function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

// Місця друку з конструктора. Два місця входять у ціну, третє й кожне наступне +200 ₴ (Юрій 26.12)
const PLACES = { back: 'Спина', chest: 'Груди', left: 'Лівий рукав', right: 'Правий рукав' };
const ALL_PLACES = Object.keys(PLACES);
// Постер друкується на весь аркуш, місць у нього немає
const STUDIO_PLACES = { tee: ALL_PLACES, hoodie: ALL_PLACES, zip: ALL_PLACES, kids: ['back', 'chest'] };
// Той самий принт на кількох речах однією заявкою, напр. футболка і худі або пара (Юрій 26.12)
const MAX_MORE = 4;
const FREE_PLACES = 2;
export const EXTRA_PLACE_UAH = 200;

const PLACEMENTS = { back: 'Спина', front: 'Груди', both: 'Спина і груди' };
const CONTROL_CHARS = /[\u0000-\u001f\u007f<>]/g;

function cleanText(raw, max) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Ціни з оточення поверх таблиці; некоректні значення ігноруються
export function customItems(overrides = {}) {
  const items = {};
  for (const [key, item] of Object.entries(CUSTOM_ITEMS)) {
    const price = Number(overrides?.[key]);
    items[key] = { ...item, priceUah: Number.isFinite(price) && price > 0 ? Math.round(price) : item.priceUah };
  }
  return items;
}

// Колір, розмір і місця друку однієї речі. Принт у всіх речей заявки спільний, тому місця беремо з неї,
// але в кожного виробу вони свої (у дитячої футболки рукави не друкуємо)
function garment(key, item, own, body) {
  const places = Array.isArray(body.places) ? (STUDIO_PLACES[key] || []).filter((p) => body.places.includes(p)) : [];
  const extraUah = Math.max(0, places.length - FREE_PLACES) * EXTRA_PLACE_UAH;
  return {
    color: item.sized ? cleanText(own.color, 30) : '',
    size: item.sized ? cleanText(own.size, 12) : '',
    placement: places.length ? places.map((p) => PLACES[p]).join(', ') : item.sized ? (PLACEMENTS[body.placement] || '') : '',
    extraUah,
    unitCents: (item.priceUah + extraUah) * 100,
  };
}

const fail = (code, message, field) => ({ ok: false, code, message, field });

function cleanUtm(raw) {
  const utm = {};
  for (const key of ['source', 'medium', 'campaign', 'content', 'term']) {
    const value = cleanText(raw?.[key], 100);
    if (value) utm[key] = value;
  }
  return utm;
}

// quantity: 1..maxQty; maxQty (за замовчуванням 10) означає «10 і більше» - гуртова партія, ціну рахує менеджер
export function validateCustomBrief(body, { maxQty, items = CUSTOM_ITEMS }) {
  if (!body || typeof body !== 'object') return fail('bad_request', 'Некоректний запит');

  const itemKey = typeof body.item === 'string' ? body.item : '';
  const item = items[itemKey];
  if (!item) return fail('item', 'Оберіть виріб', 'item');

  const more = [];
  for (const raw of Array.isArray(body.more) ? body.more.slice(0, MAX_MORE) : []) {
    const extraKey = typeof raw?.item === 'string' ? raw.item : '';
    const count = Number(raw?.quantity ?? 1);
    if (!Object.hasOwn(items, extraKey) || !Number.isInteger(count) || count < 1 || count > maxQty) return fail('more', 'Перевірте додаткові речі', 'more');
    more.push({ itemKey: extraKey, item: items[extraKey], quantity: count, ...garment(extraKey, items[extraKey], raw, body) });
  }

  const quantity = Number(body.quantity ?? 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQty) {
    return fail('quantity', `Кількість має бути від 1 до ${maxQty}`, 'quantity');
  }

  const idea = cleanText(body.idea, 280);
  if (idea.length < 3) return fail('idea', 'Опишіть ідею принта кількома словами', 'idea');

  const name = normalizeName(body.name);
  if (!name) return fail('name', 'Вкажіть імʼя', 'name');

  const phone = normalizePhone(body.phone);
  if (!phone) return fail('phone', 'Вкажіть правильний номер телефону', 'phone');

  const { color, size, placement, extraUah } = garment(itemKey, item, body, body);

  // Код подарункового сертифіката (необов'язково); помилку у форматі показуємо клієнту, щоб він перевірив код
  const certificateRaw = typeof body.certificate === 'string' ? body.certificate.trim() : '';
  const certificate = certificateRaw ? normalizeCode(certificateRaw) : '';
  if (certificateRaw && !certificate) return fail('certificate', 'Перевірте код сертифіката: SP- і 6 символів', 'certificate');

  const pageUrl = typeof body.page_url === 'string' && /^https:\/\//.test(body.page_url) ? body.page_url.slice(0, 500) : '';
  const clientId = typeof body.client_id === 'string' && /^[\w-]{8,64}$/.test(body.client_id) ? body.client_id : '';
  const click = ['fbclid', 'gclid', 'ttclid'].includes(body.click) ? body.click : '';

  return {
    ok: true,
    value: {
      itemKey,
      item,
      quantity,
      more,
      bulk: quantity + more.reduce((sum, m) => sum + m.quantity, 0) >= maxQty,
      color,
      size,
      placement,
      extraUah,
      design: typeof body.design === 'string' ? body.design.slice(0, 20) : '',
      idea,
      name,
      phone,
      city: cleanText(body.city, 60),
      utm: cleanUtm(body.utm),
      referrer: cleanText(body.referrer, 100),
      click,
      ads: cleanAds(body.ads),
      photos: Math.min(Math.max(Number.isInteger(body.photos) ? body.photos : 0, 0), MAX_PHOTOS),
      certificate,
      pageUrl,
      clientId,
      honeypot: typeof body.website === 'string' && body.website.trim() !== '',
    },
  };
}

// Параметри для картки в Telegram і товару в KeyCRM
export function customOptions(input, maxQty) {
  return [
    { name: 'Виріб', value: input.item.label },
    input.color && { name: 'Колір', value: input.color },
    input.size && { name: 'Розмір', value: input.size },
    input.placement && { name: 'Принт', value: input.placement },
    input.extraUah > 0 && { name: 'Доплата за місця друку', value: `${input.extraUah} ₴ (уже в сумі)` },
    input.bulk && { name: 'Тираж', value: `${maxQty}+ шт (гурт, ціну рахує менеджер)` },
  ].filter(Boolean);
}
