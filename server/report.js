import { STATUSES, describeSource, escapeHtml, formatMoney } from './message.js';
import { formatDayMonth } from './hours.js';

const plural = (n, one, few, many) => {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
};

export function buildWeeklyReport(orders, { from, to, timezone, currency = 'UAH', payments = [], startOf = (o) => o.created_at, funnel = [], demand = [], ab = [] }) {
  const title = `📊 <b>Звіт за тиждень ${formatDayMonth(new Date(from), timezone)}–${formatDayMonth(new Date(to), timezone)}</b>`;
  // Форма, попит і тести показуються й тоді, коли замовлень не було: саме тоді вони найпотрібніші
  const extra = [];
  const by = Object.fromEntries(funnel.map((r) => [r.event, r.n]));
  if (by.open) {
    const pct = (n) => `${Math.round(((n || 0) / by.open) * 100)}%`;
    extra.push('', '<b>Форма на сайті</b>', `Відкрили: ${by.open} · дійшли до контактів: ${by.step2 || 0} (${pct(by.step2)}) · оформили: ${by.submit || 0} (${pct(by.submit)})`);
    const worst = CLOSE_LABELS.filter(([key]) => by[key]).sort((a, b) => by[b[0]] - by[a[0]])[0];
    if (worst) extra.push(`Найчастіше закривають, коли ${worst[1]}: ${by[worst[0]]}`);
  }
  const studio = buildStudioReport(funnel);
  if (studio.length) extra.push('', ...studio);
  if (demand.length) {
    extra.push('', '<b>Хотіли, але немає в наявності</b>', ...demand.map((d) => `${escapeHtml(d.product)}, ${escapeHtml(d.variant)}: ${d.n}`));
  }
  const running = ab.filter((e) => !e.winner);
  if (running.length) extra.push('', buildAbReport(running));
  if (!orders.length) return [`${title}\n\nЗамовлень за цей період не було.`, ...extra].join('\n');

  const counts = {};
  const products = new Map();
  const sources = new Map();
  let sum = 0;
  let afterHours = 0;
  const paid = payments.length;
  const paidSum = payments.reduce((sum, p) => sum + p.amount, 0);
  const responseTimes = [];
  const managers = new Map();

  for (const o of orders) {
    counts[o.status] = (counts[o.status] || 0) + 1;
    // У суму не входять спам і скасовані замовлення
    if (o.status !== 'spam' && o.status !== 'cancelled') sum += o.data.totalCents;
    if (o.data.afterHours) afterHours += 1;
    products.set(o.data.productTitle, (products.get(o.data.productTitle) || 0) + o.data.quantity);
    const source = describeSource(o.data) || 'прямий візит';
    sources.set(source, (sources.get(source) || 0) + 1);
    // Нічні замовлення чекають не з моменту створення, а з початку робочого дня
    if (o.first_response_at) {
      const waited = Math.max(o.first_response_at - startOf(o), 0);
      responseTimes.push(waited);
      // Менеджер, який поставив останній статус (на практиці той самий, хто взяв замовлення)
      if (o.status_by) {
        const m = managers.get(o.status_by) || { n: 0, sum: 0 };
        managers.set(o.status_by, { n: m.n + 1, sum: m.sum + waited });
      }
    }
  }

  const top = (map, limit) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  const lines = [
    title,
    '',
    `Замовлень: <b>${orders.length}</b> (поза робочим часом: ${afterHours})`,
    `Сума (без спаму й скасованих): <b>${escapeHtml(formatMoney(sum, currency))}</b>`,
    '',
    '<b>Статуси</b>',
    `🆕 Без відповіді: ${counts.new || 0}`,
    ...Object.entries(STATUSES)
      .filter(([key]) => counts[key])
      .map(([key, s]) => `${s.label}: ${counts[key]}`),
  ];

  if (paid) {
    lines.push('', `💳 Оплат отримано: ${paid} на ${escapeHtml(formatMoney(paidSum, currency))}`);
  }

  if (responseTimes.length) {
    const avg = Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length / 60_000);
    lines.push('', `⏱ Середній час до першої відповіді: ${avg} хв`);
    if (managers.size > 1) {
      for (const [name, m] of [...managers.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 6)) {
        lines.push(`${escapeHtml(name)}: ${m.n} ${plural(m.n, 'замовлення', 'замовлення', 'замовлень')}, відповідь у середньому за ${Math.round(m.sum / m.n / 60_000)} хв`);
      }
    }
  }

  lines.push('', '<b>Топ товарів</b>');
  top(products, 5).forEach(([title2, qty], i) => {
    lines.push(`${i + 1}. ${escapeHtml(title2)}: ${qty} ${plural(qty, 'шт.', 'шт.', 'шт.')}`);
  });
  lines.push('', '<b>Джерела</b>');
  top(sources, 5).forEach(([name, n]) => {
    lines.push(`${escapeHtml(name)}: ${n} ${plural(n, 'замовлення', 'замовлення', 'замовлень')}`);
  });
  lines.push(...extra);
  return lines.join('\n');
}

// Ранкове зведення: що сталося за добу і що зараз чекає на менеджера
export function buildDailyDigest({ orders, payments = [], counts, currency = 'UAH', dayLabel }) {
  const real = orders.filter((o) => o.status !== 'spam' && o.status !== 'cancelled');
  const sum = real.reduce((acc, o) => acc + o.data.totalCents, 0);
  const paidSum = payments.reduce((acc, p) => acc + p.amount, 0);
  const lines = [
    `☀️ <b>Зведення на ${escapeHtml(dayLabel)}</b>`,
    '',
    `За останню добу: <b>${real.length}</b> ${plural(real.length, 'замовлення', 'замовлення', 'замовлень')} на ${escapeHtml(formatMoney(sum, currency))}`
      + (payments.length ? `, оплат ${payments.length} на ${escapeHtml(formatMoney(paidSum, currency))}` : ''),
    '',
    '<b>Зараз чекає на вас</b>',
  ];
  const todo = [
    [counts.unanswered, '🆕 Без відповіді'],
    [counts.awaitingPayment, '💳 Надіслано посилання, чекаємо оплату'],
    [counts.paidNoTtn, '📦 Оплачено, ще без ТТН'],
    [counts.atBranch, '📮 Посилок у відділенні'],
    [counts.storageSoon, '⚠️ З них скоро платне зберігання'],
  ].filter(([n]) => n > 0);
  if (todo.length) lines.push(...todo.map(([n, label]) => `${label}: <b>${n}</b>`));
  else if (!counts.crmStuck?.n) lines.push('Усе опрацьовано 👌');
  if (counts.crmStuck?.n) {
    const { n, numbers } = counts.crmStuck;
    lines.push(
      '',
      `🔁 Не передано в KeyCRM: <b>${n}</b>`,
      ...numbers.map((num) => `<code>/crm ${escapeHtml(num)}</code>`),
      ...(n > numbers.length ? [`…і ще ${n - numbers.length}`] : []),
      'Натисніть на команду, щоб скопіювати, і надішліть її сюди.',
    );
  }
  return lines.join('\n');
}

const FUNNEL_LABELS = [
  ['open', 'Відкрили форму'],
  ['step2', 'Дійшли до контактів'],
  ['submit', 'Оформили замовлення'],
];
const CLOSE_LABELS = [
  ['close_options', 'не обрали розмір чи колір'],
  ['close_contacts', 'не заповнили імʼя чи телефон'],
  ['close_delivery', 'не обрали місто чи відділення'],
  ['close_ready', 'усе заповнили, але не натиснули'],
];

// Конструктор «Свій принт»: шлях людини по кроках і чим користуються
const STUDIO_STEPS = [
  ['st_open', 'Побачили конструктор'],
  ['st_photo', 'Додали картинку'],
  ['st_form', 'Перейшли до оформлення'],
  ['st_submit', 'Надіслали заявку'],
  ['st_pay', 'Відкрили оплату'],
  ['st_paid', 'Оплатили на сайті'],
];
const STUDIO_USE = [
  ['st_text', 'текст'],
  ['st_template', 'шаблон'],
  ['st_bg', 'прибрати фон'],
  ['st_model', 'вигляд на людині'],
  ['st_share', 'посилання другу'],
  ['st_remind', 'нагадування'],
  ['st_elem', 'готові елементи'],
  ['st_set', 'кілька речей'],
  ['st_team', 'збір команди'],
  ['st_sample', '«Зробити так само»'],
  ['st_ok', 'погоджено ескізів'],
];

export function buildStudioReport(rows) {
  const by = Object.fromEntries(rows.map((r) => [r.event, r.n]));
  const opened = by.st_open || 0;
  if (!opened) return [];
  const share = (n) => `${Math.round((n / opened) * 100)}%`;
  const lines = ['<b>Конструктор принта</b>', ...STUDIO_STEPS.map(([key, label]) => `${label}: <b>${by[key] || 0}</b> (${share(by[key] || 0)})`)];
  // Заявку можна надіслати й самим текстом, без картинки, тому найбільшу втрату шукаємо лише між сусідніми кроками до заявки
  const drops = STUDIO_STEPS.slice(1, 4).map(([key, label], i) => ({ label, lost: (by[STUDIO_STEPS[i][0]] || 0) - (by[key] || 0) }));
  const worst = drops.sort((a, b) => b.lost - a.lost)[0];
  if (worst.lost > 0) lines.push(`Найбільше губимо перед кроком «${worst.label.toLowerCase()}»: ${worst.lost}`);
  const used = STUDIO_USE.filter(([key]) => by[key]).sort((a, b) => by[b[0]] - by[a[0]]);
  if (used.length) lines.push(`Чим користувалися: ${used.map(([key, label]) => `${label} ${by[key]}`).join(', ')}`);
  return lines;
}

// Воронка форми за період: де саме люди закривають попап
export function buildFunnelReport(rows, days) {
  const by = Object.fromEntries(rows.map((r) => [r.event, r.n]));
  const opened = by.open || 0;
  const title = `🔎 <b>Воронка форми за ${days} ${plural(days, 'день', 'дні', 'днів')}</b>`;
  const studio = buildStudioReport(rows);
  if (!opened && studio.length) return [title, '', ...studio].join('\n');
  if (!opened) return `${title}\n\nДаних ще немає: вони зʼявляться після оновлення розширення в Shopify і перших відкриттів форми.`;
  const share = (n) => `${Math.round((n / opened) * 100)}%`;
  const lines = [title, '', ...FUNNEL_LABELS.map(([key, label]) => `${label}: <b>${by[key] || 0}</b> (${share(by[key] || 0)})`)];
  const closes = CLOSE_LABELS.filter(([key]) => by[key]);
  if (closes.length) lines.push('', '<b>Закрили без замовлення</b>', ...closes.map(([key, label]) => `${label}: ${by[key]} (${share(by[key])})`));
  if (studio.length) lines.push('', ...studio);
  return lines.join('\n');
}

export function buildAbReport(summary) {
  if (!summary.length) return '🧪 A/B-тестів зараз немає.';
  return summary.map((e) => [
    `🧪 <b>${escapeHtml(e.title)}</b>${e.winner ? ` · переможець: «${escapeHtml(e.labels?.[e.winner] || e.winner)}»` : ' · триває'}`,
    ...Object.entries(e.variants).map(([v, s]) => `${escapeHtml(e.labels?.[v] || v)}: ${s.rate}% (${s.conversions} із ${s.views})`),
  ].join('\n')).join('\n\n');
}

// Чого хотіли, але не було в наявності: підказка для закупівлі
export function buildDemandReport(rows, days) {
  const title = `📉 <b>Хотіли, але немає в наявності · ${days} ${plural(days, 'день', 'дні', 'днів')}</b>`;
  if (!rows.length) return `${title}\n\nЗа цей час ніхто не натискав на розмір чи колір, якого немає.`;
  return [title, '', ...rows.map((d, i) => `${i + 1}. ${escapeHtml(d.product)}, ${escapeHtml(d.variant)}: <b>${d.n}</b>`), '', 'Число показує, скільки разів натиснули на відсутній варіант.'].join('\n');
}
