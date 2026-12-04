import { test, expect } from "playwright/test";
import { loginAsAdmin, collectHydrationErrors } from "./helpers";

test.beforeEach(async ({ context }) => {
  await loginAsAdmin(context);
});

test("主机徽标显示真实 host，且不再硬编码 local:3000", async ({ page }) => {
  const hydrationErrors = collectHydrationErrors(page);
  await page.goto("/");

  const badges = page.getByTestId("host-badge");
  const count = await badges.count();
  expect(count).toBeGreaterThanOrEqual(1);

  const expectedHost = new URL(page.url()).host.replace(/^local:/, "");
  for (let i = 0; i < count; i++) {
    await expect(badges.nth(i)).toHaveText(expectedHost);
  }
  await expect(page.getByText("local:3000")).toHaveCount(0);
  expect(hydrationErrors).toEqual([]);
});

test("SSR 首屏渲染占位符（无错误地址、无闪烁错误内容）", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  // 服务端 HTML 中应是占位符或真实 host，绝不能是 local:3000
  const html = await page.content();
  expect(html).not.toContain("local:3000");
});
