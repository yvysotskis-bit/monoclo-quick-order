// Створення експрес-накладної (ТТН) Нової пошти за даними замовлення.
// Відправник: наш акаунт (ключ API) і відділення відправника з налаштувань.
import crypto from 'node:crypto';

const text = (v) => (typeof v === 'string' ? v.trim() : '');

const kyivDate = (date, timezone) => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(date)
    .reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return `${parts.day}.${parts.month}.${parts.year}`;
};

// Прізвище з окремого поля, інакше з «Імʼя Прізвище» в полі імені
export function recipientNames({ name, surname }) {
  const first = text(name).split(' ').filter(Boolean);
  if (text(surname)) return { first: first[0] || '', last: text(surname) };
  if (first.length >= 2) return { first: first[0], last: first.slice(1).join(' ') };
  return null;
}

const uah = (cents) => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));

// Помилка з кодом, за яким бот підбирає кнопки: cod_unavailable, postomat_payer, latin_name
export class TtnError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function createTtnService({ np, config, store, now = () => new Date() }) {
  const call = (model, method, props) => np.call(model, method, props, { retries: 3 });
  const first = async (model, method, props) => (await call(model, method, props))[0];

  // Відправник знаходиться один раз і зберігається в базі
  async function sender() {
    // У ключ входить відбиток API-ключа: після заміни ключа (іншого акаунта) відправник знаходиться заново
    const fingerprint = crypto.createHash('sha256').update(String(config.novaPoshtaApiKey || '')).digest('hex').slice(0, 10);
    const key = `np_sender:${fingerprint}:${config.npSenderCity}:${config.npSenderWarehouse}`;
    const cached = store.getMeta(key);
    if (cached) return JSON.parse(cached);

    const counterparty = await first('Counterparty', 'getCounterparties', { CounterpartyProperty: 'Sender', Page: '1' });
    if (!counterparty?.Ref) throw new Error('у кабінеті Нової пошти не знайдено відправника');
    const contact = await first('Counterparty', 'getCounterpartyContactPersons', { Ref: counterparty.Ref, Page: '1' });
    if (!contact?.Ref) throw new Error('у кабінеті Нової пошти не знайдено контактну особу відправника');
    const phone = config.npSenderPhone || text(contact.Phones).split(',')[0];
    if (!phone) throw new Error('не вказано телефон відправника (змінна NP_SENDER_PHONE)');

    const rows = await call('AddressGeneral', 'getWarehouses', {
      CityName: config.npSenderCity, Limit: '500', Page: '1', Language: 'UA',
    });
    const matching = rows.filter((r) => text(r.Number) === config.npSenderWarehouse && r.CategoryOfWarehouse !== 'Postomat');
    if (!matching.length) throw new Error(`не знайдено відділення №${config.npSenderWarehouse} у місті ${config.npSenderCity}`);
    // Назву міста можуть носити кілька населених пунктів: вгадувати відправника не можна
    if (new Set(matching.map((r) => r.CityRef)).size > 1) {
      throw new Error(`відділення №${config.npSenderWarehouse} знайдено в кількох населених пунктах з назвою «${config.npSenderCity}», уточніть NP_SENDER_CITY`);
    }
    const warehouse = matching[0];

    const value = {
      counterparty: counterparty.Ref, contact: contact.Ref, phone,
      city: warehouse.CityRef, address: warehouse.Ref,
    };
    store.setMeta(key, JSON.stringify(value));
    return value;
  }

  async function recipientAddress({ delivery, recipientRef, cityRef }) {
    if (delivery.method !== 'courier') return delivery.point.ref;
    if (!delivery.street?.name || !delivery.house) throw new Error('для адресної доставки потрібні вулиця й будинок');
    const save = (streetRef) => first('Address', 'save', {
      CounterpartyRef: recipientRef, StreetRef: streetRef, BuildingNumber: delivery.house, Flat: delivery.apartment || '',
    });
    // Спочатку SettlementStreetRef із пошуку вулиць; якщо Нова пошта його не прийняла — вулиця з довідника міста
    let address = null;
    if (delivery.street.ref) {
      try { address = await save(delivery.street.ref); } catch { address = null; }
    }
    if (!address?.Ref) {
      const street = await first('Address', 'getStreet', { CityRef: cityRef, FindByString: delivery.street.name.replace(/^(вул\.|вулиця|просп\.|проспект|пров\.|провулок)\s*/i, ''), Limit: '1' });
      if (!street?.Ref) throw new Error(`не знайдено вулицю «${delivery.street.name}»`);
      address = await save(street.Ref);
    }
    if (!address?.Ref) throw new Error('не вдалося зберегти адресу одержувача');
    return address.Ref;
  }

  // order — рядок із бази; paidCents — сума, сплачена наперед
  async function create({ order, paidCents, noCod = false, senderPays = false }) {
    const d = order.data;
    const delivery = d.delivery;
    if (!delivery?.method) throw new Error('клієнт не обрав спосіб доставки Новою поштою');
    if (!delivery.city?.ref) throw new Error('місто не обране зі списку Нової пошти');
    if (delivery.method !== 'courier' && !delivery.point?.ref) throw new Error('не обрано відділення чи поштомат');
    const names = recipientNames(d);
    if (!names) throw new Error('немає прізвища одержувача (у замовленні лише імʼя)');

    // Правила Нової пошти (розділ «Коди помилок»), які краще перевірити до запиту, щоб дати менеджеру зрозумілу пораду
    const cod = Math.max(d.totalCents - paidCents, 0);
    const wantsCod = cod > 0 && !noCod;
    if (delivery.method === 'postomat') {
      if (wantsCod) {
        throw new TtnError('Контроль оплати недоступний для поштомата «Нова пошта». Попросіть клієнта оплатити повну суму кнопкою «💳 Залишок» під замовленням, потім створіть ТТН ще раз.', 'cod_unavailable');
      }
      if (!senderPays) {
        throw new TtnError('Нова пошта забороняє платника «Одержувач» для відправлень у поштомат: доставку оплачує відправник (ви). Якщо згодні, натисніть кнопку нижче.', 'postomat_payer');
      }
    }
    if (delivery.method === 'courier' && wantsCod) {
      throw new TtnError('Контроль оплати працює лише для доставки у відділення, на адресну доставку він недоступний. Попросіть клієнта оплатити повну суму кнопкою «💳 Залишок», потім створіть ТТН ще раз.', 'cod_unavailable');
    }
    // Платник «Одержувач» вимагає даних одержувача кирилицею
    if (!senderPays && delivery.method !== 'postomat' && /[A-Za-z]/.test(`${names.first}${names.last}`)) {
      throw new TtnError('Імʼя або прізвище одержувача вписані латиницею, а Нова пошта для платника «Одержувач» приймає лише кирилицю. Уточніть дані в клієнта й створіть ТТН у кабінеті Нової пошти.', 'latin_name');
    }

    const from = await sender();
    // CityRef (довідник міст) відрізняється від SettlementRef, тому беремо його з будь-якої точки населеного пункту
    const cityKey = `np_city:${delivery.city.ref}`;
    let cityRef = delivery.city.deliveryCity || store.getMeta(cityKey);
    if (!cityRef) {
      const probe = await first('AddressGeneral', 'getWarehouses', { SettlementRef: delivery.city.ref, Limit: '1', Language: 'UA' });
      if (!probe?.CityRef) throw new Error('Нова пошта не має відділень у цьому населеному пункті');
      cityRef = probe.CityRef;
      store.setMeta(cityKey, cityRef);
    }

    const recipient = await first('Counterparty', 'save', {
      FirstName: names.first,
      LastName: names.last,
      MiddleName: '',
      Phone: d.phone.replace(/\D/g, ''),
      Email: '',
      CounterpartyType: 'PrivatePerson',
      CounterpartyProperty: 'Recipient',
    });
    const contactRef = recipient?.ContactPerson?.data?.[0]?.Ref;
    if (!recipient?.Ref || !contactRef) throw new Error('не вдалося створити одержувача в Новій пошті');

    const addressRef = await recipientAddress({ delivery, recipientRef: recipient.Ref, cityRef });
    const parcel = config.npParcel;
    const info = `${d.productTitle}${(d.options || []).length ? ` (${d.options.map((o) => o.value).join(', ')})` : ''} - ${d.quantity}шт${(d.more || []).map((m) => `; ${m.title} (${m.options.map((o) => o.value).join(', ')}) - ${m.quantity}шт`).join('')}`;

    const props = {
      // Для поштомата платник «Одержувач» заборонений правилами Нової пошти
      PayerType: senderPays ? 'Sender' : 'Recipient',
      PaymentMethod: 'Cash',
      DateTime: kyivDate(now(), config.timezone),
      CargoType: 'Parcel',
      ServiceType: delivery.method === 'courier' ? 'WarehouseDoors' : 'WarehouseWarehouse',
      SeatsAmount: '1',
      Description: config.npDescription,
      AdditionalInformation: info.slice(0, 100),
      // За документацією оціночна вартість це ціле число гривень
      Cost: String(Math.round(d.totalCents / 100)),
      // Фактична вага обовʼязкова за документацією (OptionsSeat уточнює параметри місця)
      Weight: String(parcel.weightKg),
      OptionsSeat: [{
        // Об'єм місця в м³ (розміри в см): 30×25×5 см = 0,00375 м³
        volumetricVolume: String(Number(((parcel.length * parcel.width * parcel.height) / 1e6).toFixed(6))),
        volumetricWidth: String(parcel.width),
        volumetricLength: String(parcel.length),
        volumetricHeight: String(parcel.height),
        weight: String(parcel.weightKg),
      }],
      CitySender: from.city,
      Sender: from.counterparty,
      SenderAddress: from.address,
      ContactSender: from.contact,
      SendersPhone: from.phone,
      CityRecipient: cityRef,
      Recipient: recipient.Ref,
      RecipientAddress: addressRef,
      ContactRecipient: contactRef,
      RecipientsPhone: d.phone.replace(/\D/g, ''),
    };
    if (wantsCod) {
      // «Контроль оплати» (оплата товару при отриманні) або класичний «Грошовий переказ»
      if (config.npCodMode === 'transfer') {
        // Документація: сума зворотної доставки грошей передається цілим числом гривень (приклад «4552»)
        props.BackwardDeliveryData = [{ PayerType: 'Recipient', CargoType: 'Money', RedeliveryString: String(Math.round(cod / 100)) }];
      } else {
        props.AfterpaymentOnGoodsCost = uah(cod);
      }
    }

    let rows;
    try {
      // Довший тайм-аут: повільна відповідь не має виглядати збоєм, коли накладну вже створено
      rows = await np.call('InternetDocument', 'save', props, { retries: 3, timeoutMs: 25_000 });
    } catch (err) {
      // Звʼязок обірвався, поки Нова пошта могла виконати запит: накладну МОГЛО бути створено
      if (err.transport) {
        throw new TtnError('Нова пошта не відповіла вчасно, тож невідомо, чи накладну створено. Перевірте кабінет Нової пошти: якщо ТТН для цього замовлення там уже є, не створюйте другу.', 'ambiguous');
      }
      throw err;
    }
    const doc = rows[0];
    if (!doc?.IntDocNumber) throw new Error('Нова пошта не повернула номер ТТН');
    const deliveryCost = Number(doc.CostOnSite);
    return {
      number: doc.IntDocNumber,
      ref: doc.Ref || '',
      codUah: noCod ? 0 : cod / 100,
      unpaidUah: noCod ? cod / 100 : 0,
      costUah: Math.round(d.totalCents / 100),
      // Вартість доставки, яку Нова пошта розрахувала для одержувача: допомагає помітити хибний тариф
      deliveryUah: Number.isFinite(deliveryCost) && deliveryCost > 0 ? deliveryCost : 0,
      senderPays,
      warnings: (rows.warnings || []).map(String).filter(Boolean),
    };
  }

  return { create };
}
