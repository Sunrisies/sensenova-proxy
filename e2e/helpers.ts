import { createHmac, randomBytes } from "node:crypto";
import type { BrowserContext, ConsoleMessage, Page } from "playwright/test";
import { BASE_URL, TEST_SESSION_SECRET } from "../playwright.config";

/** 复刻 src/lib/auth.ts 的会话签发：HMAC-SHA256(payload) base64url */
export function signAdminSession(secret = TEST_SESSION_SECRET): string {
  const nonce = randomBytes(16).toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 8 * 60 * 60;
  const payload = `admin.${nonce}.${expires}`;
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export async function loginAsAdmin(context: BrowserContext): Promise<void> {
  await context.addCookies([
    {
      name: "sensenova_admin_session",
      value: signAdminSession(),
      url: BASE_URL,
    },
  ]);
}

/** 收集 hydration / React 水合相关报错 */
export function collectHydrationErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (/hydrat|did not match|server HTML|client-side exception/i.test(text)) errors.push(text);
  });
  page.on("pageerror", (error) => {
    if (/hydrat/i.test(String(error))) errors.push(String(error));
  });
  return errors;
}

/** WCAG 相对亮度 / 对比度 */
function luminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

export function parseRgb(value: string): [number, number, number] {
  const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) throw new Error(`无法解析颜色: ${value}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
