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
  rounds: 1,
  concurrency: 3,
  stream: false,
  model_count: 2,
  models: [
    {
      model: "fast-model",
      rounds: 1,
      success: 1,
      failed: 0,
      success_rate: 1,
      avg_duration_ms: 120,
      min_duration_ms: 120,
      avg_ttfb_ms: 30,
      recommended: true,
      details: [],
    },
    {
      model: "slow-model",
      rounds: 1,
      success: 1,
      failed: 0,
      success_rate: 1,
      avg_duration_ms: 300,
      min_duration_ms: 300,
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
  const events = [
    { type: "start", endpoint_id: "ep-1", endpoint_name: "测试端点", rounds: 1, concurrency: 3, stream: false, total: 2 },
    { type: "round", model: "fast-model", round: 1, total_rounds: 1, success: true, duration_ms: 120, ttfb_ms: 30 },
    { type: "model", model: benchmark.models[0], completed: 1, total: 2 },
    { type: "round", model: "slow-model", round: 1, total_rounds: 1, success: true, duration_ms: 300, ttfb_ms: 50 },
    { type: "model", model: benchmark.models[1], completed: 2, total: 2 },
    { type: "done", ...benchmark, elapsed_ms: 500 },
  ];
  const newline = String.fromCharCode(10);
  await page.route("**/api/endpoints/ep-1/benchmark", async (route) => {
    // 人为延迟，让进度条有可见的“进行中”状态
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.fulfill({
      status: 200,
      contentType: "application/x-ndjson",
      body: events.map((event) => JSON.stringify(event)).join(newline) + newline,
    });
  });
});

test("一键基准测试显示排行、推荐模型并可选用", async ({ page }) => {
  await page.goto("/test");

  // 选择端点（Base UI Select）
  await page.getByRole("combobox").first().click();
  await page.getByRole("option", { name: /测试端点/ }).click();

  const runBenchmark = page.getByRole("button", { name: "一键基准测试" });
  await expect(runBenchmark).toBeEnabled();
  await runBenchmark.click();
  await expect(page.getByText("正在测速")).toBeVisible();

  await expect(page.getByText("模型基准测试")).toBeVisible();
  const fastRow = page.getByRole("row", { name: /fast-model/ });
  await expect(fastRow).toContainText("推荐");
  await expect(fastRow).toContainText("100%");
  await expect(fastRow).toContainText("120 ms");

  await fastRow.getByRole("button", { name: "使用" }).click();
  await expect(page.getByText("已选用 fast-model")).toBeVisible();
});
