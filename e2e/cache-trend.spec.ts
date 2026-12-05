import { test, expect } from "playwright/test";
import { loginAsAdmin } from "./helpers";

test.beforeEach(async ({ context, page }) => {
  await loginAsAdmin(context);
  await page.route("**/api/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ total: 1, healthy: 1, unhealthy: 0, endpoints: [] }),
    }),
  );
  await page.route("**/api/usages", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ endpoints: [] }),
    }),
  );
  await page.route("**/api/stats/trends?*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        range: "24h",
        since: 0,
        bucketSeconds: 3600,
        points: [
          {
            bucket: Math.floor(Date.now() / 1000) - 3600,
            model: "demo-model",
            requests: 10,
            total_tokens: 1000,
            prompt_tokens: 800,
            cached_tokens: 400,
          },
        ],
      }),
    }),
  );
});

test("首页趋势图包含缓存命中率趋势", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("缓存命中率趋势")).toBeVisible({ timeout: 15000 });
});
