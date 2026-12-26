// Погодження ескізу на сайті (Юрій 26.12). Менеджер надсилає картинку відповіддю на картку заявки в робочій групі,
// бот повертає посилання /pages/konstruktor?eskiz=<код>. Клієнт там погоджує ескіз або пише правку й одразу платить.
// Код у посиланні сам є доступом: клієнт часто відкриває його з іншого телефону, ніж той, з якого робив заявку,
// тому сторінка не показує ні імені, ні телефону. Картинки лишаються в Telegram, у базі лише їхні номери.
import crypto from 'node:crypto';
import { sniffImage } from './custom-print.js';
import { clientTextBlock, escapeHtml, formatMoney, parseAmountKopecks } from './message.js';

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 6;
const TTL_MS = 60 * 24 * 3600e3;
const TOKEN = /^[A-Za-z0-9_-]{20}$/;
const CLOSED = ['spam', 'cancelled'];

export class SketchError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}
const fail = (status, code, message) => { throw new SketchError(status, code, message); };
const clean = (raw, max) => (typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

function imageOf(message) {
  // Telegram дає кілька розмірів фото, останній найбільший
  const photo = message.photo?.at(-1);
  if (photo) return { id: photo.file_id, size: photo.file_size || 0 };
  const doc = message.document;
  return doc && /^image\/(jpeg|png|webp)$/.test(doc.mime_type || '') ? { id: doc.file_id, size: doc.file_size || 0 } : null;
}

// payable(order): чи можна оплатити заявку на сайті
export function createSketches({ store, telegram, payable, supports, maxAmountUah, now, log = console }) {
  // Заявку знаходимо за карткою або за номером у будь-якому повідомленні бота про неї
  function orderOf(reply) {
    const direct = store.findByMessageId(reply.message_id);
    if (direct) return direct;
    const number = reply.from?.is_bot && /#(\d{8}-\d{6}(?:-\d+)?)/.exec(reply.text || reply.caption || '');
    return number ? store.findByNumber(number[1]) : null;
  }

  // true, якщо повідомлення було ескізом до заявки «Свій принт»
  async function fromMessage(message, { actor, storeOrigin }) {
    if (!message.reply_to_message) return false;
    const image = imageOf(message);
    const order = image && orderOf(message.reply_to_message);
    if (!order || order.data.kind !== 'custom' || !supports(order)) return false;
    const reply = (text) => telegram.sendText(text, { replyTo: message.message_id }).catch((err) => log.error('sketch reply failed', err.message));
    if (image.size > MAX_BYTES) {
      await reply('Файл більший за 10 МБ, на сторінці погодження він відкривався б надто довго. Надішліть його як фото.');
      return true;
    }

    const old = store.getSketch(order.id);
    // Альбом приходить окремими повідомленнями: усі картинки альбому це один ескіз
    if (message.media_group_id && old?.data.group === message.media_group_id) {
      if (old.data.files.length < MAX_FILES) {
        old.data.files.push(image.id);
        store.saveSketch(old);
      }
      return true;
    }
    const caption = clean(message.caption, 300);
    const amount = parseAmountKopecks(caption);
    const price = amount && amount <= maxAmountUah * 100 ? amount : null;
    const sketch = {
      order_id: order.id,
      token: old?.token || crypto.randomBytes(15).toString('base64url'),
      updated_at: now().getTime(),
      data: { v: (old?.data.v || 0) + 1, files: [image.id], group: message.media_group_id || '', note: price ? '' : caption, state: 'wait', text: '' },
    };
    store.saveSketch(sketch);
    // Нова сума стає сумою заявки: інакше залишок і післяплата в ТТН рахувалися б від старої ціни
    if (price) store.setOrderPrice(order.id, price);

    const { data } = store.getOrder(order.id);
    const url = `${storeOrigin}/pages/konstruktor?eskiz=${sketch.token}`;
    await reply([
      `🖌 Ескіз ${sketch.data.v > 1 ? `(варіант ${sketch.data.v}) ` : ''}до заявки #${escapeHtml(order.order_number)} готовий до погодження${actor ? `, додав(ла) ${escapeHtml(actor)}` : ''}.`,
      `Сума для клієнта: <b>${escapeHtml(formatMoney(data.totalCents, data.currency))}</b>${price ? '. Виправте її й у KeyCRM' : '. Інша сума: надішліть ескіз ще раз і підпишіть його числом, напр. 1850'}`,
      ...(sketch.data.note ? [`Клієнт побачить підпис: «${escapeHtml(sketch.data.note)}»`] : []),
      ...clientTextBlock('Текст клієнту', `Ескіз вашого принта готовий: ${url} Подивіться й натисніть «Друкуйте» або напишіть, що змінити.`),
    ].join('\n'));
    return true;
  }

  function find(token) {
    const sketch = TOKEN.test(String(token || '')) ? store.findSketch(token) : null;
    const order = sketch && store.getOrder(sketch.order_id);
    if (!order || now().getTime() - sketch.updated_at > TTL_MS) fail(404, 'not_found', 'Ескіз не знайдено або термін посилання минув. Напишіть менеджеру');
    if (CLOSED.includes(order.status)) fail(410, 'closed', 'Заявка вже неактивна. Напишіть менеджеру');
    return { sketch, order };
  }

  function view(token) {
    const { sketch: { data: s }, order } = find(token);
    const paidCents = store.paidTotal(order.id);
    return {
      ok: true,
      number: order.order_number,
      items: [order.data, ...(order.data.more || [])].map((d) => ({ options: d.options.map((o) => ({ name: o.name, value: o.value })), quantity: d.quantity })),
      v: s.v,
      files: s.files.length,
      note: s.note,
      state: s.state,
      text: s.text,
      value: order.data.totalCents / 100,
      left: Math.max(0, order.data.totalCents - paidCents) / 100,
      paid: paidCents >= order.data.totalCents,
      payable: payable(order),
    };
  }

  // Клієнт відповів. v захищає від відповіді на старий варіант, якщо дизайнер щойно надіслав новий
  function answer({ token, v, act, text }) {
    const { sketch, order } = find(token);
    const s = sketch.data;
    if (v !== s.v) fail(409, 'changed', 'Дизайнер щойно надіслав новий варіант. Подивіться його');
    const paid = store.paidTotal(order.id) >= order.data.totalCents;
    const say = (body) => telegram.sendText(body, { replyTo: order.tg_message_id || undefined }).catch((err) => log.error('sketch notice failed', err.message));
    if (act === 'ok') {
      if (s.state === 'ok') return { ...view(token), fresh: false };
      Object.assign(s, { state: 'ok', text: '' });
      store.saveSketch(sketch);
      say(`✅ Клієнт погодив ескіз${s.v > 1 ? ` (варіант ${s.v})` : ''} до заявки #${escapeHtml(order.order_number)}. ${paid ? 'Оплачено повністю, можна друкувати.' : 'Друкуємо після повної оплати.'}`);
      return { ...view(token), fresh: true };
    }
    if (act !== 'fix') fail(400, 'bad_request', 'Некоректний запит');
    if (s.state === 'ok' && paid) fail(409, 'locked', 'Ескіз погоджено й оплачено, річ уже могла піти в друк. Терміново напишіть менеджеру');
    const wish = clean(text, 600);
    if (wish.length < 3) fail(422, 'text', 'Напишіть, що змінити');
    Object.assign(s, { state: 'fix', text: wish });
    store.saveSketch(sketch);
    say(`✏️ Клієнт просить змінити ескіз до заявки #${escapeHtml(order.order_number)}:\n«${escapeHtml(wish)}»\nНовий варіант надішліть відповіддю на картку заявки, посилання в клієнта лишиться те саме.`);
    return { ...view(token), fresh: true };
  }

  async function file(token, index) {
    const { sketch } = find(token);
    const id = /^\d$/.test(String(index)) ? sketch.data.files[Number(index)] : null;
    if (!id) fail(404, 'not_found', 'Файл не знайдено');
    let buffer;
    try { buffer = await telegram.download(id, MAX_BYTES); } catch (err) {
      log.error('sketch download failed', err.message);
      fail(502, 'upstream', 'Картинка не завантажилась. Оновіть сторінку');
    }
    const type = sniffImage(buffer);
    if (!type) fail(415, 'bad_type', 'Файл не відкривається');
    return { buffer, mime: type.mime };
  }

  // Заявка до оплати: лише після «Друкуйте»
  function approved(token) {
    const { sketch, order } = find(token);
    if (sketch.data.state !== 'ok') fail(409, 'approve', 'Спершу погодьте ескіз');
    return order;
  }

  return { fromMessage, view, answer, file, approved };
}
