# monoclo-bg

Cloudflare Worker, який прибирає фон у конструкторі принтів. Приймає картинку лише з перепусткою `?t=`, яку видає
сервер замовлень (`server/bg-token.js`, `/proxy/bg-token`): 20 на годину з адреси, 160 на добу. Без цього будь-який
скрипт за день вичерпав би 5 000 безкоштовних картинок на місяць. Render цю папку не використовує.

## Деплой

1. `npx wrangler deploy` у цій папці, під акаунтом Cloudflare власника.
2. Перевірка з `Origin: https://monoclo.com.ua`, `content-type: image/jpeg` і малим фото:
   без `t` та з підробленим `t` має бути 401, зі справжнім 200 і `image/webp`. Справжню перепустку (живе 120 с) дає
   `curl -s -X POST -H 'content-type: application/json' -d '{}' https://monoclo.com.ua/apps/quick-order/bg-token`.
   Та сама перепустка вдруге: 401 `used`.
3. Якщо зі справжньою перепусткою не 200, викотити коміт із попереднім робочим кодом через `wrangler deploy`.
   `wrangler rollback` не повертає версії, старші за появу `UsedPass` (Durable Object): Cloudflare це забороняє.
   Клас `UsedPass` з коду не прибирати без міграції `deleted_classes`.
