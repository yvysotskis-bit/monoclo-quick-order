// Перепустка на «Прибрати фон» у конструкторі принтів.
// Навіщо: Worker з видаленням фону відкритий в інтернет, а безкоштовних картинок 5 000 на місяць. Без перепустки
// ліміт за день вичерпав би будь-який скрипт. Перепустку видаємо лише через App Proxy магазину, з обмеженням на
// людину й на добу. Підпис Ed25519: Worker бере відкритий ключ з /bg-key, спільного секрету між сервісами немає.
import crypto from 'node:crypto';

const META_KEY = 'bg_token_key';
const HOUR = 3600e3;
export const BG_TTL_SEC = 120;
export const BG_PER_IP_HOUR = 20;
// 160 × 31 день = 4 960, тобто менше за безкоштовні 5 000
export const BG_PER_DAY = 160;

export function createBgTokens({ store, now }) {
  let privateKey = null;
  function key() {
    if (privateKey) return privateKey;
    let pem = store.getMeta(META_KEY);
    if (!pem) {
      pem = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
      store.setMeta(META_KEY, pem);
    }
    privateKey = crypto.createPrivateKey(pem);
    return privateKey;
  }

  return {
    publicKey: () => ({ kty: 'OKP', crv: 'Ed25519', x: crypto.createPublicKey(key()).export({ format: 'jwk' }).x }),
    // null = ліміт вичерпано
    issue(ip) {
      const t = now().getTime();
      if (!store.takeHit(`bg:${ip}`, BG_PER_IP_HOUR, HOUR, t)) return null;
      if (!store.takeHit('bg-day', BG_PER_DAY, 24 * HOUR, t)) return null;
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(t / 1000) + BG_TTL_SEC, id: crypto.randomBytes(9).toString('base64url') })).toString('base64url');
      return `${payload}.${crypto.sign(null, Buffer.from(payload), key()).toString('base64url')}`;
    },
  };
}
