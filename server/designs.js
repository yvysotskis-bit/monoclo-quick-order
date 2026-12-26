// Макети з конструктора «Свій принт» (тема: assets/mcl-studio.js).
// Навіщо на сервері: оригінали картинок мають дійти до дизайнера без стиснення, макет відкривається за посиланням
// (друг, інший телефон), а замовлення з кошика несе лише номер макета. Файли лежать на диску поруч із базою.
// Файл надходить частинами по 2 МБ: так великий оригінал проходить через App Proxy і мобільний інтернет.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from './custom-print.js';
import { escapeHtml } from './message.js';

const MB = 1024 * 1024;
const DAY = 24 * 3600e3;

export const PART_BYTES = 2 * MB;
export const MAX_FILE_BYTES = 20 * MB;
export const MAX_DESIGN_BYTES = 60 * MB;
const MAX_FILES = 26; // 8 елементів × (оригінал + без фону + копія для браузера) + макет
const MAX_STATE = 24_000;
// Диск Render 1 ГБ спільний із базою та її копіями, тому макетам віддаємо не більше половини
const MAX_TOTAL_BYTES = 500 * MB;
// Незавершене зникає за добу, посилання для друзів за 30 днів, макети з кошика й заявок за 120
const KEEP = { partial: DAY, share: 30 * DAY, cart: 120 * DAY, order: 120 * DAY };

// Файли для друку з макета (Юрій 26.12): p1…p6 це PNG по одному на місце друку, p0 це картинка речі без ціни для виробництва
const PRINT_KEY = /^p[0-6]$/;
const SECRET_KEY = 'design_print_key';

const ID = /^[A-Za-z0-9]{12}$/;
const KEY = /^(sheet|[ocv]\d{1,2})$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

const clean = (raw, max) => (typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// Оригінал може бути не лише JPG/PNG/WebP: iPhone віддає HEIC, дизайнери надсилають SVG
function sniffOriginal(buf) {
  const image = sniffImage(buf);
  if (image) return image;
  const brand = buf.length > 12 && buf.toString('ascii', 4, 8) === 'ftyp' ? buf.toString('ascii', 8, 12) : '';
  if (/^(hei[cfsx]|hev[cx]|mif1|msf1)$/.test(brand)) return { mime: 'image/heic', ext: 'heic' };
  if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', ext: 'avif' };
  if (/^GIF8[79]a/.test(buf.toString('ascii', 0, 6))) return { mime: 'image/gif', ext: 'gif' };
  // SVG може містити скрипти, тому віддаємо його лише як файл для завантаження
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(buf.toString('utf8', 0, 2000).replace(/^\uFEFF/, ''))) return { mime: 'application/octet-stream', ext: 'svg' };
  return null;
}

export class DesignError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}
const fail = (status, code, message) => { throw new DesignError(status, code, message); };

export function createDesigns({ store, dir, publicUrl = '', now, log = console, maxTotalBytes = MAX_TOTAL_BYTES, storeOrigin = '' }) {
  const folder = (id) => path.join(dir, id);
  const url = (id) => (publicUrl ? `${publicUrl}/d/${id}` : '');

  // Номер макета клієнт сам дає друзям у посиланні, тому для файлів друку його мало: потрібен ще ключ.
  // Ключ є лише в посиланні з картки заявки в Telegram і коментаря KeyCRM
  function managerKey(id) {
    let secret = store.getMeta(SECRET_KEY);
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      store.setMeta(SECRET_KEY, secret);
    }
    return crypto.createHmac('sha256', secret).update(`print:${id}`).digest('base64url').slice(0, 24);
  }
  function isManager(id, key) {
    const want = Buffer.from(managerKey(id));
    const got = Buffer.from(typeof key === 'string' ? key : '');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  function drop(id) {
    fs.rmSync(folder(id), { recursive: true, force: true });
    store.deleteDesign(id);
  }

  // Прибирає прострочене, а коли місця мало, то найстаріші макети: спершу посилання для друзів, потім кошики.
  // Макети заявок і свіжі кошики (клієнт міг щойно оплатити) не чіпає
  function prune(need = 0) {
    const t = now().getTime();
    for (const d of store.designs()) {
      if (t - d.created_at > (d.ready ? KEEP[d.kind] || KEEP.share : KEEP.partial)) drop(d.id);
    }
    let total = store.designBytes();
    const spare = store.designs().filter((d) => d.kind === 'share').concat(store.designs().filter((d) => d.kind === 'cart' && t - d.created_at > 14 * DAY));
    for (const d of spare) {
      if (total + need <= maxTotalBytes) break;
      drop(d.id);
      total -= d.bytes;
    }
    return total + need <= maxTotalBytes;
  }

  function create(body, clientId) {
    if (!/^[\w-]{8,64}$/.test(String(clientId || ''))) fail(400, 'bad_request', 'Некоректний запит');
    const state = typeof body.state === 'string' ? body.state : '';
    try { if (!state || state.length > MAX_STATE || typeof JSON.parse(state) !== 'object') throw new Error(); } catch { fail(422, 'state', 'Макет не вдалося прочитати'); }
    const files = (Array.isArray(body.files) ? body.files : []).map((f) => ({ key: String(f?.key || ''), size: Number(f?.size) }));
    if (!files.length || files.length > MAX_FILES || new Set(files.map((f) => f.key)).size !== files.length
      || files.some((f) => !KEY.test(f.key) || !Number.isInteger(f.size) || f.size < 1)) fail(422, 'files', 'Некоректний список файлів');
    const bytes = files.reduce((s, f) => s + f.size, 0);
    if (files.some((f) => f.size > MAX_FILE_BYTES) || bytes > MAX_DESIGN_BYTES) fail(413, 'too_large', 'Файли завеликі');
    if (!prune(bytes)) fail(507, 'full', 'Зараз не вдалося зберегти макет');
    const id = Array.from(crypto.randomBytes(12), (b) => ALPHABET[b % ALPHABET.length]).join('');
    fs.mkdirSync(folder(id), { recursive: true });
    store.insertDesign({
      id, clientId, createdAt: now().getTime(), bytes, kind: body.kind === 'cart' ? 'cart' : 'share',
      data: { state, title: clean(body.title, 200), lines: (Array.isArray(body.lines) ? body.lines : []).slice(0, 8).map((l) => clean(l, 600)).filter(Boolean), files },
    });
    return { ok: true, id, part: PART_BYTES };
  }

  function owned(id, clientId) {
    const d = ID.test(String(id || '')) ? store.getDesign(id) : null;
    if (!d || !clientId || d.client_id !== clientId) fail(404, 'not_found', 'Макет не знайдено');
    return d;
  }

  // Частини йдуть по черзі; повтор тієї самої частини після обриву просто перезаписує її.
  // target: ім'я готового файлу на диску
  function writePart(id, meta, body, target) {
    const part = Number(body.part);
    const parts = meta ? Math.ceil(meta.size / PART_BYTES) : 0;
    if (!meta || !Number.isInteger(part) || part < 0 || part >= parts) fail(422, 'part', 'Некоректна частина файлу');
    const buf = Buffer.from(typeof body.data === 'string' ? body.data : '', 'base64');
    if (buf.length !== Math.min(PART_BYTES, meta.size - part * PART_BYTES)) fail(422, 'part', 'Файл дійшов не повністю');
    const file = path.join(folder(id), `${target}.part`);
    const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (have < part * PART_BYTES) fail(409, 'order', 'Частини мають іти по черзі');
    const fd = fs.openSync(file, have ? 'r+' : 'w');
    try { fs.writeSync(fd, buf, 0, buf.length, part * PART_BYTES); } finally { fs.closeSync(fd); }
    if (part === parts - 1) {
      const type = sniffOriginal(fs.readFileSync(file));
      if (!type) { fs.rmSync(file, { force: true }); fail(415, 'bad_type', 'Це не схоже на картинку'); }
      Object.assign(meta, type, { done: true });
      fs.renameSync(file, path.join(folder(id), target));
    }
  }

  function putPart(body) {
    const d = owned(body.id, body.client_id);
    if (d.ready) return { ok: true, ready: true };
    const meta = d.data.files.find((f) => f.key === body.key);
    writePart(d.id, meta, body, meta?.key);
    const ready = d.data.files.every((f) => f.done);
    store.saveDesign(d.id, { data: d.data, ready });
    return { ok: true, ready, ...(ready ? { url: url(d.id) } : {}) };
  }

  const find = (id) => {
    const d = ID.test(String(id || '')) ? store.getDesign(id) : null;
    return d?.ready ? d : null;
  };

  /* ---------- файли для друку: їх робить менеджер у браузері зі сторінки макета ---------- */

  function printable(body) {
    const d = find(body.id);
    if (!d || !isManager(d.id, body.k)) fail(404, 'not_found', 'Макет не знайдено. Відкрийте посилання з картки заявки ще раз');
    return d;
  }

  // Нові файли лежать окремо (p1.123456), доки не дійдуть усі: Принт-хаб завжди бачить цілий набір
  function printStart(body) {
    const d = printable(body);
    const files = (Array.isArray(body.files) ? body.files : []).map((f) => ({
      key: String(f?.key || ''), size: Number(f?.size), name: clean(f?.name, 60), label: clean(f?.label, 80), note: clean(f?.note, 120),
    }));
    if (files.length < 2 || !files.some((f) => f.key === 'p0') || new Set(files.map((f) => f.key)).size !== files.length
      || files.some((f) => !PRINT_KEY.test(f.key) || !Number.isInteger(f.size) || f.size < 1)) fail(422, 'files', 'Некоректний список файлів');
    const bytes = files.reduce((s, f) => s + f.size, 0);
    if (files.some((f) => f.size > MAX_FILE_BYTES) || bytes > MAX_DESIGN_BYTES) fail(413, 'too_large', 'Файли завеликі');
    if (!prune(bytes)) fail(507, 'full', 'Зараз не вдалося зберегти файли');
    dropPrint(d.id, d.data.printNext);
    d.data.printNext = { at: Math.max(now().getTime(), (d.data.print?.at || 0) + 1), files };
    store.saveDesign(d.id, { data: d.data, ready: true });
    return { ok: true, part: PART_BYTES };
  }

  function dropPrint(id, set) {
    for (const f of set?.files || []) for (const tail of ['', '.part']) fs.rmSync(path.join(folder(id), `${f.key}.${set.at}${tail}`), { force: true });
  }

  function printPart(body) {
    const d = printable(body);
    const next = d.data.printNext;
    const meta = next?.files.find((f) => f.key === body.key);
    writePart(d.id, meta, body, `${meta?.key}.${next?.at}`);
    if (meta.done && meta.mime !== (meta.key === 'p0' ? 'image/jpeg' : 'image/png')) fail(415, 'bad_type', 'Файл для друку має бути PNG');
    const ready = next.files.every((f) => f.done);
    let bytes = null;
    if (ready) {
      const size = (set) => (set?.files || []).reduce((s, f) => s + f.size, 0);
      bytes = d.bytes + size(next) - size(d.data.print);
      dropPrint(d.id, d.data.print);
      d.data.print = next;
      delete d.data.printNext;
    }
    store.saveDesign(d.id, { data: d.data, ready: true, bytes });
    return { ok: true, ready };
  }

  // Список для Принт-хабу (monoclo-print-hub, src/ind.js pullMakets): він питає за номером макета з назви позиції в KeyCRM
  function printInfo(id) {
    const p = find(id)?.data.print;
    if (!p) fail(404, 'not_found', 'Файлів для друку ще немає');
    return { ok: true, at: p.at, files: p.files.filter((f) => f.key !== 'p0').map(({ key, name, label, note, size }) => ({ key, name, label, note, size })) };
  }

  function file(id, key) {
    const d = find(id);
    const print = PRINT_KEY.test(key) ? d?.data.print : null;
    const meta = (print || d?.data)?.files.find((f) => f.key === key);
    if (!meta) return null;
    try { return { ...meta, buffer: fs.readFileSync(path.join(folder(id), print ? `${key}.${print.at}` : meta.key)) }; } catch (err) {
      log.error('design file missing', id, key, err.message);
      return null;
    }
  }

  // Те, що потрібне конструктору, щоб відкрити макет за посиланням
  function open(id) {
    const d = find(id);
    if (!d) fail(404, 'not_found', 'Макет не знайдено або його термін минув');
    return { ok: true, id: d.id, state: JSON.parse(d.data.state), files: d.data.files.map((f) => f.key) };
  }

  // Макет замовлено: тримаємо довше, ніж чернетку
  function claim(id, clientId) {
    const d = find(id);
    if (!d || d.client_id !== clientId) return null;
    store.saveDesign(id, { data: d.data, ready: true, kind: 'order' });
    return { id, url: url(id) && `${url(id)}?k=${managerKey(id)}`, originals: d.data.files.filter((f) => f.key[0] === 'o').map((f) => f.key) };
  }

  const size = (n) => (n < MB ? `${Math.max(1, Math.round(n / 1024))} КБ` : `${(n / MB).toFixed(1).replace('.', ',')} МБ`);
  const NAMES = { o: 'Оригінал', c: 'Без фону', v: 'Копія для перегляду' };
  // Сторінка для менеджера й дизайнера: макет, параметри й файли для друку
  function page(id, key = '') {
    const d = find(id);
    if (!d) return null;
    const manager = isManager(id, key);
    let draw = '';
    try { draw = clean(JSON.parse(d.data.state).draw, 40); } catch { /* стан перевірено під час створення */ }
    const made = (d.data.print?.files || []).filter((f) => f.key !== 'p0');
    const day = (t) => new Date(t).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
    const print = !manager ? '' : draw
      ? `<p>Цей принт малює дизайнер за фото клієнта, стиль «${escapeHtml(draw)}». Файл для друку дає дизайнер.</p>`
      : `<p><a class="go" href="${storeOrigin}/pages/konstruktor?maket=${id}#druk=${encodeURIComponent(key)}">${made.length ? 'Зробити файл ще раз' : 'Зробити файл для друку'}</a></p>
<p><span>PNG без фону в розмірі з макета, окремо для кожного місця. Якщо з клієнтом погодили інший ескіз, файл має дати дизайнер.</span></p>
${made.length ? `<ul>${made.map((f) => `<li><a href="/d/${id}/${f.key}" download="${escapeHtml(f.name)}.png">${escapeHtml(f.label)}</a> <span>PNG, ${size(f.size)}${f.note ? `, ${escapeHtml(f.note)}` : ''}</span></li>`).join('')}</ul><p><span>Зроблено ${day(d.data.print.at)}. Принт-хаб бере ці файли сам.</span></p>` : ''}`;
    const links = d.data.files.filter((f) => f.key !== 'sheet' && f.key[0] !== 'v')
      .map((f) => `<li><a href="/d/${id}/${f.key}" download="maket-${id}-${f.key}.${f.ext}">${NAMES[f.key[0]]} ${Number(f.key.slice(1))}</a> <span>${f.ext.toUpperCase()}, ${size(f.size)}</span></li>`).join('');
    return `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Макет ${id}</title>
<style>body{margin:0;font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif;background:#fff;color:#111}main{max-width:960px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:24px 0 8px}img{width:100%;height:auto;border-radius:12px;background:#e9eaec}p{margin:6px 0}ul{padding:0;margin:0;list-style:none}
a.go{display:inline-block;padding:14px 22px;border-radius:10px;background:#111;color:#fff;text-decoration:none}
li{padding:12px 0;border-bottom:1px solid #eee}a{color:#111;font-weight:600}span{color:#666}</style></head>
<body><main><h1>${escapeHtml(d.data.title || 'Свій принт')}</h1><p><span>Макет ${id}</span></p>
<img src="/d/${id}/sheet" alt="Макет клієнта">
${d.data.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}
${print ? `<h2>Файл для друку</h2>${print}` : ''}
<h2>Файли клієнта</h2>${links ? `<ul>${links}</ul>` : '<p>Клієнт не додавав картинок, у макеті лише текст.</p>'}
</main></body></html>`;
  }

  return { create, putPart, printStart, printPart, printInfo, open, file, claim, page, prune, url };
}
