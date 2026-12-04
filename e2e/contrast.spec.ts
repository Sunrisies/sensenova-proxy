import { test, expect } from "playwright/test";
import { loginAsAdmin, contrastRatio, parseRgb } from "./helpers";

// 说明：未引入 @axe-core/playwright（避免新增依赖），改为确定性的 token 级对比度断言：
// 直接对主题变量解析后的计算色值计算 WCAG 对比度，覆盖 light 与 dark 两套主题。
// 这等价于 axe 的 color-contrast 规则所校验的核心命题（正文 4.5:1）。

test.beforeEach(async ({ context }) => {
  await loginAsAdmin(context);
});

async function ratioOf(page: import("playwright/test").Page, selector: string, bgSelector: string) {
  return page.evaluate(
    ([sel, bgSel]) => {
      const el = document.querySelector(sel);
      const bg = document.querySelector(bgSel);
      if (!el || !bg) return null;
      const color = getComputedStyle(el).color;
      // 背景可能透明，沿祖先链找第一个非透明背景
      let node: Element | null = bg;
      let background = "rgba(0, 0, 0, 0)";
      while (node) {
        const candidate = getComputedStyle(node).backgroundColor;
        if (!candidate.endsWith(", 0)")) { background = candidate; break; }
        node = node.parentElement;
      }
      return { color, background };
    },
    [selector, bgSelector] as const,
  );
}

for (const theme of ["light", "dark"] as const) {
  test(`muted-foreground 在 ${theme} 主题下满足 WCAG AA（≥4.5:1）`, async ({ page }) => {
    await page.goto("/");
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await page.reload();

    // 侧栏分组标题（原 text-slate-400 10px 文本）位于 aside（桌面侧栏）
    const result = await ratioOf(page, "aside nav .text-muted-foreground", "aside");
    expect(result).not.toBeNull();
    const ratio = contrastRatio(parseRgb(result!.color), parseRgb(result!.background));
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  test(`foreground 在 ${theme} 主题页面背景上满足 WCAG AA`, async ({ page }) => {
    await page.goto("/");
    await page.evaluate((t) => localStorage.setItem("theme", t), theme);
    await page.reload();

    const result = await ratioOf(page, "aside .text-foreground", "aside");
    expect(result).not.toBeNull();
    const ratio = contrastRatio(parseRgb(result!.color), parseRgb(result!.background));
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
}
