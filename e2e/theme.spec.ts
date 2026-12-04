import { test, expect } from "playwright/test";
import { loginAsAdmin, collectHydrationErrors } from "./helpers";

test.beforeEach(async ({ context }) => {
  await loginAsAdmin(context);
});

test("主题切换：light/dark/system 循环并持久化到 localStorage", async ({ page }) => {
  const hydrationErrors = collectHydrationErrors(page);
  await page.goto("/");

  const toggle = page.getByRole("button", { name: /主题|切换主题/ }).first();
  await expect(toggle).toBeVisible();
  // 等待客户端水合完成（data-theme 仅在水合后输出）
  await expect(toggle).toHaveAttribute("data-theme", /light|dark|system/);

  const themeState = () =>
    page.evaluate(() => ({
      dark: document.documentElement.classList.contains("dark"),
      stored: localStorage.getItem("theme"),
    }));

  // 依次点三轮：应覆盖 light、dark、system 三种取值且与 data-theme 同步
  // 默认 system，点击顺序固定为 light -> dark -> system
  for (const value of ["light", "dark", "system"] as const) {
    await toggle.click();
    await expect(toggle).toHaveAttribute("data-theme", value);
    const state = await themeState();
    expect(state.stored).toBe(value);
    if (value === "light") expect(state.dark).toBe(false);
    if (value === "dark") expect(state.dark).toBe(true);
  }

  // 持久化：刷新后主题仍在
  await page.evaluate(() => localStorage.setItem("theme", "dark"));
  await page.reload();
  expect((await themeState()).dark).toBe(true);

  expect(hydrationErrors).toEqual([]);
});

test("system 主题跟随 prefers-color-scheme", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("theme", "system"));

  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);

  await page.emulateMedia({ colorScheme: "light" });
  await page.reload();
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(false);
});
