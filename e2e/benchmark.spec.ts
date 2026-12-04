import { test, expect } from "playwright/test";
import { loginAsAdmin } from "./helpers";

const endpoint = {
  id: "ep-1",
  name: "测试端点",
  url: "https://example.invalid",
  priority: 1,
  weight: 1,
  enabled: true,
  healthy: true,
};

const benchmark = {
  endpoint_id: "ep-1",
  endpoint_name: "测试端点",
  rounds: 3,
  concurrency: 3,
  stream: false,
  model_count: 2,
  models: [
    {
      model: "fast-model",
      rounds: 3,
      success: 3,
      failed: 0,
      success_rate: 1,
      avg_duration_ms: 120,
      min_duration_ms: 100,
      avg_ttfb_ms: 30,
      recommended: true,
      details: [],
    },
    {
      model: "slow-model",
      rounds: 3,
      success: 3,
      failed: 0,
      success_rate: 1,
      avg_duration_ms: 300,
      min_duration_ms: 280,
      avg_ttfb_ms: 50,
      recommended: false,
      details: [],
    },
  ],
};

test.beforeEach(async ({ context, page }) => {
  await loginAsAdmin(context);
  await page.route("**/api/endpoints", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([endpoint]),
    }),
  );
  await page.route("**/api/endpoints/ep-1/models", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [{ id: "fast-model" }, { id: "slow-model" }] }),
    }),
  );
  await page.route("**/api/endpoints/ep-1/benchmark", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(benchmark),
    }),
  );
});

test("一键基准测试显示排行、推荐模型并可选用", async ({ page }) => {
  await page.goto("/test");

  // 选择端点（Base UI Select）
  await page.getByRole("combobox").first().click();
  await page.getByRole("option", { name: /测试端点/ }).click();

  const runBenchmark = page.getByRole("button", { name: "一键基准测试" });
  await expect(runBenchmark).toBeEnabled();
  await runBenchmark.click();

  await expect(page.getByText("模型基准测试")).toBeVisible();
  const fastRow = page.getByRole("row", { name: /fast-model/ });
  await expect(fastRow).toContainText("推荐");
  await expect(fastRow).toContainText("100%");
  await expect(fastRow).toContainText("120 ms");

  await fastRow.getByRole("button", { name: "使用" }).click();
  await expect(page.getByText("已选用 fast-model")).toBeVisible();
});
