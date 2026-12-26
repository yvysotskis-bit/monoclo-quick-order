import { DurableObject } from "cloudflare:workers";

// One object per pass id. Rate limiting bindings are approximate and let a pass through several times (26.12),
// a Durable Object answers exactly once.
export class UsedPass extends DurableObject {
  async take() {
    if (await this.ctx.storage.get("used")) return false;
    await this.ctx.storage.put("used", true);
    // A pass lives 120 s (server/bg-token.js), so after 10 minutes the record is useless
    await this.ctx.storage.setAlarm(Date.now() + 600e3);
    return true;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
