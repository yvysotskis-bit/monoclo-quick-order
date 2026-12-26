// The site's order server signs a short-lived pass (Ed25519). The public key comes from its /bg-key.
const KEY_URL = "https://monoclo-quick-order.onrender.com/bg-key";
const KEY_TTL = 3600e3;
let cached = null; // { key, at }

const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function publicKey(fresh) {
  if (cached && !fresh && Date.now() - cached.at < KEY_TTL) return cached.key;
  try {
    const r = await fetch(KEY_URL, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`key ${r.status}`);
    const { kty, crv, x } = await r.json();
    cached = { key: await crypto.subtle.importKey("jwk", { kty, crv, x }, { name: "Ed25519" }, false, ["verify"]), at: Date.now() };
  } catch (err) {
    // Server restarting: keep using the last known key
    if (!cached) throw err;
  }
  return cached.key;
}

// Returns the pass id, or null when the pass is missing, forged or expired. Throws when no key is available.
export async function checkToken(token) {
  const m = /^([\w-]{10,300})\.([\w-]{80,100})$/.exec(token || "");
  if (!m) return null;
  let sig, payload;
  try {
    sig = bytes(m[2]);
    payload = JSON.parse(new TextDecoder().decode(bytes(m[1])));
  } catch {
    return null;
  }
  // Checked before the signature, so junk never triggers a key request
  if (!(payload?.exp > Date.now() / 1000) || typeof payload.id !== "string") return null;
  const data = new TextEncoder().encode(m[1]);
  const valid = async (fresh) => crypto.subtle.verify({ name: "Ed25519" }, await publicKey(fresh), sig, data);
  if (await valid(false)) return payload.id;
  // The key may have been replaced; ask again, but not more often than once a minute
  if (cached && Date.now() - cached.at > 60e3 && (await valid(true))) return payload.id;
  return null;
}
