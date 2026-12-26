// Background removal for the monoclo.com.ua print builder.
// Images are processed in memory only: never stored, never logged.
import { checkToken } from "./token.js";

export { UsedPass } from "./used.js";

const ORIGINS = new Set(["https://monoclo.com.ua", "https://www.monoclo.com.ua"]);
const PREVIEW = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.shopifypreview\.com$/;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BYTES = 10 * 1024 * 1024;

const allowed = (origin) => ORIGINS.has(origin) || PREVIEW.test(origin);

const cors = (origin) => ({
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
  vary: "Origin",
});

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", vary: "Origin", ...headers },
  });

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    if (!allowed(origin)) return json(403, { error: "origin" });
    const h = cors(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    if (request.method !== "POST") return json(405, { error: "method" }, { ...h, allow: "POST, OPTIONS" });

    const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!TYPES.has(type)) return json(415, { error: "type" }, h);
    if (Number(request.headers.get("content-length")) > MAX_BYTES) return json(413, { error: "size" }, h);

    const { success } = await env.RL.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
    if (!success) return json(429, { error: "limit" }, h);

    let pass;
    try {
      pass = await checkToken(new URL(request.url).searchParams.get("t"));
    } catch (err) {
      console.error("key", err?.message);
      return json(503, { error: "key" }, h);
    }
    if (!pass) return json(401, { error: "token" }, h);
    // One pass, one picture
    try {
      if (!(await env.USED.getByName(pass).take())) return json(401, { error: "used" }, h);
    } catch (err) {
      // The pass itself is valid: a storage failure must not stop customers
      console.error("used", err?.message);
    }

    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) return json(413, { error: "size" }, h);

    try {
      const result = await env.IMAGES.input(new Response(buf).body)
        .transform({ segment: "foreground", width: 3000, height: 3000, fit: "scale-down" })
        .output({ format: "image/webp", quality: 90 });
      const image = result.response();
      return new Response(image.body, {
        headers: { ...h, "content-type": "image/webp", "cache-control": "no-store" },
      });
    } catch (err) {
      console.error("images", err?.code ?? null, err?.message);
      return json(502, { error: "images", code: err?.code || null }, h);
    }
  },
};
