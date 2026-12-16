import { chromium } from "playwright";

export class BrowserSession {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
  }

  async launch() {
    const headless = String(process.env.OPENDIVE_HEADLESS || "false") === "true";
    this.browser = await chromium.launch({ headless });
    this.context = await this.browser.newContext({ viewport: { width: 1280, height: 800 } });
    this.page = await this.context.newPage();
  }

  async close() {
    if (this.browser) await this.browser.close().catch(() => {});
    this.browser = null;
    this.context = null;
    this.page = null;
  }

  async pageInfo() {
    if (!this.page) return "(no page)";
    return `${this.page.url()} — ${await this.page.title().catch(() => "")}`;
  }

  async act(cmd) {
    const page = this.page;
    if (!page) throw new Error("Browser not launched");

    switch (cmd.action) {
      case "open": {
        if (!cmd.url) throw new Error("open needs url");
        await page.goto(cmd.url, { waitUntil: "domcontentloaded", timeout: 30000 });
        return `Opened ${page.url()} (${await page.title().catch(() => "")})`;
      }
      case "click": {
        if (!cmd.selector) throw new Error("click needs selector");
        await page.locator(cmd.selector).first().click({ timeout: 8000 });
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
        return `Clicked ${cmd.selector}. Now at ${page.url()}`;
      }
      case "type": {
        if (!cmd.selector) throw new Error("type needs selector");
        const loc = page.locator(cmd.selector).first();
        await loc.fill(String(cmd.text ?? ""), { timeout: 8000 });
        if (cmd.submit) await loc.press("Enter").catch(() => {});
        return `Typed into ${cmd.selector}.`;
      }
      case "scroll": {
        const dir = cmd.direction === "up" ? -800 : 800;
        await page.mouse.wheel(0, dir);
        return `Scrolled ${cmd.direction || "down"}.`;
      }
      case "read": {
        const title = await page.title().catch(() => "");
        const url = page.url();
        const text = await page.evaluate(() => {
          const pick = (sel) => [...document.querySelectorAll(sel)]
            .map(el => el.innerText?.trim())
            .filter(Boolean)
            .slice(0, 60);
          const headings = pick("h1,h2,h3");
          const links = [...document.querySelectorAll("a")]
            .map(a => ({ text: (a.innerText || "").trim().slice(0, 80), href: a.href }))
            .filter(a => a.text && a.href && !a.href.startsWith("javascript:"))
            .slice(0, 40);
          const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 3500);
          return { headings, links, body };
        });
        return JSON.stringify({ url, title, ...text });
      }
      default:
        throw new Error(`Unknown action: ${cmd.action}`);
    }
  }
}
