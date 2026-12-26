export function createTelegram({ token, chatId, fetchFn }) {
  async function call(method, payload) {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      // Токен в помилку не потрапляє: лише метод і опис від Telegram
      throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    }
    return data.result;
  }

  // Файл (фото або документ) через multipart: бінарні дані не можна передати в JSON
  async function upload(method, field, { buffer, filename, mime }, extra) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.append(field, new Blob([buffer], { type: mime }), filename);
    const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    return data.result;
  }

  return {
    chatId: String(chatId),
    // Фото у відповідь на картку замовлення; якщо Telegram не прийме як фото (розміри, формат) - надсилаємо документом
    sendFile: async (file, { caption, replyTo } = {}) => {
      const extra = {
        caption,
        reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
      };
      try {
        return await upload('sendPhoto', 'photo', file, extra);
      } catch {
        return upload('sendDocument', 'document', file, extra);
      }
    },
    // Оригінал для друку завжди документом: фото Telegram стискає
    sendDocument: (file, { caption, replyTo } = {}) => upload('sendDocument', 'document', file, {
      caption,
      reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
    }),
    // Картинка, яку менеджер надіслав у групу. Адреса файлу містить токен, тому в помилку вона не потрапляє
    download: async (fileId, maxBytes) => {
      const { file_path: filePath } = await call('getFile', { file_id: fileId });
      const res = await fetchFn(`https://api.telegram.org/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(20000) })
        .catch((err) => { throw new Error(`Telegram file failed: ${err.name}`); });
      if (!res.ok) throw new Error(`Telegram file failed: ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error('Telegram file too large');
      return buffer;
    },
    sendOrder: (text, replyMarkup) => call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    }),
    sendText: (text, { replyTo, replyMarkup } = {}) => call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
      reply_markup: replyMarkup,
    }),
    // Просить конкретного менеджера відповісти на це повідомлення (force_reply лише для згаданого користувача)
    sendPrompt: (text, { replyTo } = {}) => call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
      reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Сума в гривнях, наприклад 1500' },
    }),
    editMessage: ({ messageId, text, entities, replyMarkup }) => call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      entities,
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    }),
    // Те саме, але текст у HTML (картки сертифікатів)
    editHtml: ({ messageId, text, replyMarkup }) => call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    }),
    // Віджет у повідомленні (Bot API 10.4): HTML до 32 КБ, сервер Telegram сам його стискає й перевіряє
    sendWidget: (html) => call('sendWidget', { chat_id: chatId, html }),
    clearButtons: (messageId) => call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
    answerCallback: (id, text) => call('answerCallbackQuery', { callback_query_id: id, text }),
    setWebhook: (url, secretToken) => call('setWebhook', {
      url,
      secret_token: secretToken,
      allowed_updates: ['callback_query', 'message'],
    }),
  };
}
