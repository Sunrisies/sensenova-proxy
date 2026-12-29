import { test, expect, type Page } from "playwright/test";
import { loginAsAdmin } from "./helpers";

// 窄屏视口：汉堡按钮与抽屉仅 < md 渲染
test.use({ viewport: { width: 390, height: 844 } });

async function openDrawer(page: Page) {
  const hamburger = page.getByRole("button", { name: "打开菜单" });
  await expect(hamburger).toBeVisible();
  await hamburger.click();
  const dialog = page.getByRole("dialog", { name: "导航菜单" });
  await expect(dialog).toBeVisible();
  return { hamburger, dialog };
}

test.beforeEach(async ({ context, page }) => {
  await loginAsAdmin(context);
  await page.goto("/");
});

test("抽屉是可访问对话框：role/aria-modal/可访问名称/aria-controls 唯一指向", async ({ page }) => {
  const hamburger = page.getByRole("button", { name: "打开菜单" });
  const controlsBeforeOpen = await hamburger.getAttribute("aria-controls");
  expect(controlsBeforeOpen).toBeTruthy();

  const { dialog } = await openDrawer(page);

  await expect(dialog).toHaveAttribute("aria-modal", "true");
  // 汉堡按钮的 aria-controls 指向真实存在的、唯一的对话框元素（打开后 hamburger 被 inert，不能再查询）
  await expect(dialog).toHaveId(controlsBeforeOpen!);
  await expect(page.locator(`[id="${controlsBeforeOpen}"]`)).toHaveCount(1);
});

test("打开后焦点进入抽屉，Tab 在抽屉内循环", async ({ page }) => {
  const { dialog } = await openDrawer(page);

  // 焦点已移入抽屉
  await expect.poll(() =>
    page.evaluate(() => {
      const active = document.activeElement;
      const dlg = document.querySelector('[role="dialog"]');
      return !!dlg && !!active && dlg.contains(active);
    }),
  ).toBe(true);

  // 连续 Tab：焦点永远不会落到背景内容上（焦点圈禁）。
  // Base UI 的焦点哨兵（sentinel span / body）允许短暂出现，但
  // 顶栏按钮、主内容链接等背景可交互元素绝不可获得焦点。
  const classify = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      const dlg = document.querySelector('[role="dialog"]');
      if (!active || !dlg) return { where: "missing", info: "" };
      if (dlg.contains(active)) return { where: "inside", info: "" };
      if (active.tagName === "BODY") return { where: "guard", info: "" };
      if (active.tagName === "SPAN" && active.getAttribute("tabindex") === "-1") return { where: "guard", info: "" };
      if (active.id === "nextjs-portal" || active.tagName === "NEXTJS-PORTAL" || active.closest("#nextjs-portal, nextjs-portal")) {
        return { where: "guard", info: "" };
      }
      // 浏览器地址栏/外部 UI 会让 activeElement 临时变为 body 的父级或 iframe 哨兵；
      // 这里只关心背景应用交互元素，Base UI 焦点哨兵一律视为 guard。
      if (active.hasAttribute("data-base-ui-focus-guard") || active.hasAttribute("data-base-ui-focus-sentinel")) {
        return { where: "guard", info: "" };
      }
      if (active.getAttribute("aria-hidden") === "true") return { where: "guard", info: "" };
      if (active.tagName === "DIV" && active.getAttribute("tabindex") === "-1") return { where: "guard", info: "" };
      return {
        where: "outside",
        info: `${active.tagName}#${active.id}:${String(active.className).slice(0, 160)}`,
      };
    });
  let sawReturnToInside = 0;
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press("Tab");
    const { where, info } = await classify();
    expect(where, `焦点逃到背景元素: ${info}`).not.toBe("outside");
    if (where === "inside") sawReturnToInside++;
  }
  // 焦点在 30 次 Tab 内多次回到抽屉内部，证明循环圈禁而非逃出
  expect(sawReturnToInside).toBeGreaterThan(10);
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press("Shift+Tab");
    const back = await classify();
    expect(back.where, `Shift+Tab 焦点逃到背景元素: ${back.info}`).not.toBe("outside");
  }

  await expect(dialog).toBeVisible();
});

test("抽屉打开时背景不可交互（inert 或 aria-hidden）", async ({ page }) => {
  await openDrawer(page);
  const backgroundExposed = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const header = document.querySelector("header");
    const main = document.querySelector("main");
    const aside = document.querySelector("aside");
    // 背景容器应被 inert 或 aria-hidden，且抽屉自身不受影响
    const covered = (el: Element | null) =>
      !el || el.closest("[inert]") !== null || el.closest('[aria-hidden="true"]') !== null;
    const dlgHidden = dlg?.closest("[inert]") !== null || dlg?.closest('[aria-hidden="true"]') !== null;
    return { header: covered(header), main: covered(main), aside: covered(aside), dlgHidden };
  });
  expect(backgroundExposed.header).toBe(true);
  expect(backgroundExposed.main).toBe(true);
  expect(backgroundExposed.dlgHidden).toBe(false);
});

test("Esc 关闭抽屉并把焦点还原到汉堡按钮", async ({ page }) => {
  const { hamburger, dialog } = await openDrawer(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(hamburger).toBeFocused();
});

test("点击遮罩关闭抽屉并还原焦点", async ({ page }) => {
  const { hamburger, dialog } = await openDrawer(page);
  // 遮罩在抽屉右侧区域
  await page.mouse.click(370, 500);
  await expect(dialog).toBeHidden();
  await expect(hamburger).toBeFocused();
});

test("点击导航项关闭抽屉", async ({ page }) => {
  const { dialog } = await openDrawer(page);
  await dialog.getByRole("link", { name: "测试" }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/test$/);
});
