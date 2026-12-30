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

  // Selectors the model may emit: CSS (incl. aria-ref=e12), our generated
  // role:<role>[name="<accessible name>"], or text:<string>.
  resolve(page, selector) {
    const s = String(selector);
    if (s.startsWith("role:")) {
      const m = s.match(/^role:([a-zA-Z]+)(?:\[name=(?:"([^"]*)"|([^\]]+))\])?$/);
      if (!m) throw new Error(`bad role selector: ${s}`);
      return page.getByRole(m[1], { name: m[2] ?? m[3], exact: false });
    }
    if (s.startsWith("text:")) return page.getByText(s.slice(5), { exact: false });
    return page.locator(s);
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
        await this.resolve(page, cmd.selector).first().click({ timeout: 8000 });
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
        return `Clicked ${cmd.selector}. Now at ${page.url()}`;
      }
      case "type": {
        if (!cmd.selector) throw new Error("type needs selector");
        const loc = this.resolve(page, cmd.selector).first();
        await loc.fill(String(cmd.text ?? ""), { timeout: 8000 });
        if (cmd.submit) await loc.press("Enter").catch(() => {});
        return `Typed into ${cmd.selector}.`;
      }
      case "scroll": {
        const dir = cmd.direction === "up" ? -800 : 800;
        await page.mouse.wheel(0, dir);
        return `Scrolled ${cmd.direction || "down"}.`;
      }
      case "wait": {
        const s = Math.min(10, Math.max(0, Number(cmd.seconds) || 1));
        await page.waitForTimeout(s * 1000);
        return `Waited ${s}s.`;
      }
      case "back": {
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
        return `Went back. Now at ${page.url()}`;
      }
      case "press": {
        if (!cmd.key) throw new Error("press needs key");
        if (cmd.selector) await this.resolve(page, cmd.selector).first().press(String(cmd.key), { timeout: 8000 });
        else await page.keyboard.press(String(cmd.key));
        return `Pressed ${cmd.key}.`;
      }
      case "select": {
        if (!cmd.selector) throw new Error("select needs selector");
        await this.resolve(page, cmd.selector).first().selectOption(String(cmd.value ?? ""), { timeout: 8000 });
        return `Selected ${cmd.value} in ${cmd.selector}.`;
      }
      case "read": {
        const title = await page.title().catch(() => "");
        // ARIA snapshot refs (aria-ref=e12) are the robust selector: they are
        // assigned by role/name in the accessibility tree and survive most
        // re-renders that would break positional CSS paths.
        const aria = await page.locator("body").ariaSnapshot().catch(() => "");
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
          const selectorFor = (el) => {
            if (el.id) return `#${CSS.escape(el.id)}`;
            const tid = el.getAttribute("data-testid");
            if (tid) return `[data-testid="${tid}"]`;
            const name = el.getAttribute("name");
            if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
            const aria = el.getAttribute("aria-label");
            if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria}"]`;
            const ph = el.getAttribute("placeholder");
            if (ph) return `${el.tagName.toLowerCase()}[placeholder="${ph}"]`;
            let path = el.tagName.toLowerCase();
            let node = el;
            while (node.parentElement && node.parentElement !== document.body) {
              node = node.parentElement;
              const sibs = [...node.parentElement.children].filter((c) => c.tagName === node.tagName);
              path = `${node.tagName.toLowerCase()}:nth-of-type(${sibs.indexOf(node) + 1}) > ${path}`;
              if (path.length > 140) break;
            }
            return path;
          };
          const elements = [...document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="link"],[role="textbox"]')]
            .filter((el) => el.offsetParent !== null || el.getClientRects().length)
            .slice(0, 50)
            .map((el) => {
              const text = (el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("aria-label") || "").trim().slice(0, 60);
              const type = (el.getAttribute("type") || "").toLowerCase();
              const role = el.getAttribute("role")
                || (el.tagName === "BUTTON" || (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(type)) ? "button"
                : el.tagName === "A" ? "link"
                : el.tagName === "SELECT" ? "combobox"
                : el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? "textbox"
                : null);
              return {
                selector: selectorFor(el),
                // getByRole(role, {name}) — resolved by accessible name, survives CSS-path churn.
                roleSelector: role && text ? `role:${role}[name="${text.replace(/"/g, "")}"]` : null,
                tag: el.tagName.toLowerCase(),
                text,
              };
            })
            .filter((e) => e.selector);
          return { headings, links, elements, body };
        });
        return JSON.stringify({ url, title, ...text, aria: aria.slice(0, 4500) });
      }
      default:
        throw new Error(`Unknown action: ${cmd.action}`);
    }
  }
}
