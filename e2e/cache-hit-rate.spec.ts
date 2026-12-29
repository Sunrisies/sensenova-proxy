import { test, expect } from "playwright/test";
import { loginAsAdmin } from "./helpers";

const statsResponse = {
  endpoints: [],
  models: ["demo-model"],
  stats: {
    total_requests: 10,
    successful_requests: 9,
    failed_requests: 1,
    prompt_tokens: 1000,
    cached_tokens: 250,
    completion_tokens: 500,
    total_tokens: 1500,
    cache_hit_rate: 0.25,
    by_model: [
      {
        model: "demo-model",
        requests: 10,
        successful_requests: 9,
        failed_requests: 1,
        prompt_tokens: 1000,
        cached_tokens: 250,
        completion_tokens: 500,
        total_tokens: 1500,
        cache_hit_rate: 0.25,
      },
    ],
  },
};

test.beforeEach(async ({ context, page }) => {
  await loginAsAdmin(context);
  await page.route("**/api/stats?*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(statsResponse),
    }),
  );
});

test("用量统计显示缓存命中率 KPI 与模型明细", async ({ page }) => {
  await page.goto("/stats");

  await expect(page.getByText("缓存命中率").first()).toBeVisible();
  await expect(page.getByText("25.0%").first()).toBeVisible();

  const table = page.locator("table").first();
  await expect(table).toContainText("缓存命中率");
  await expect(table).toContainText("250");
  await expect(table).toContainText("25.0%");
});
