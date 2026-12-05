import { test, expect } from "playwright/test";
import { loginAsAdmin } from "./helpers";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const log = {
  id: "log-1",
  endpoint_id: "ep-1",
  endpoint_name: "测试端点",
  method: "POST",
  path: "chat/completions",
  status: 200,
  duration: 1234,
  success: true,
  switched: false,
  model: "demo-model",
  stream: false,
  prompt_tokens: 100,
  cached_tokens: 25,
  total_tokens: 125,
  has_request_body: true,
  created_at: Math.floor(Date.now() / 1000),
};

test.beforeEach(async ({ context }) => {
  await loginAsAdmin(context);
});

test("日志列表只显示入口，点开才取请求正文", async ({ page }) => {
  let captureGetCount = 0;
  let bodyGetCount = 0;

  await page.route("**/api/logs/stream", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: "data: {\"type\":\"connected\"}\n\n",
    }),
  );
  await page.route("**/api/settings/capture", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ enabled: false, source: "app_meta" }),
    }),
  );
  await page.route("**/api/logs?**", (route) => {
    captureGetCount += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ logs: [log], total: 1, page: 1, pageSize: 20 }),
    });
  });
  await page.route("**/api/logs/log-1/body", (route) => {
    bodyGetCount += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        request_body: "{\"model\":\"demo-model\",\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
        request_bytes: 72,
        request_truncated: false,
        limit_bytes: 4 * 1024 * 1024,
      }),
    });
  });

  await page.goto("/logs");
  await expect(page.getByRole("button", { name: "查看正文" })).toBeVisible();
  await expect(page.getByText("缓存命中 25.0%")).toBeVisible();
  // 列表接口不应包含正文；正文只由详情接口按需返回
  expect(captureGetCount).toBeGreaterThanOrEqual(1);
  expect(bodyGetCount).toBe(0);

  await page.getByRole("button", { name: "查看正文" }).click();
  const dialog = page.getByRole("dialog", { name: "请求正文" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("demo-model");
  await expect(dialog).toContainText("72 B");
  await expect(dialog.getByText("\"model\":\"demo-model\"")).toBeVisible();
  expect(bodyGetCount).toBe(1);

  await dialog.getByRole("button", { name: "复制正文" }).click();
  await expect(page.getByText("已复制请求正文")).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("\"model\":\"demo-model\"");
});

test("采集开关调用 PUT 并反映新状态", async ({ page }) => {
  let putBody: unknown = null;

  await page.route("**/api/logs/stream", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: "data: {\"type\":\"connected\"}\n\n",
    }),
  );
  await page.route("**/api/logs?**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ logs: [], total: 0, page: 1, pageSize: 20 }),
    }),
  );
  await page.route("**/api/settings/capture", async (route) => {
    if (route.request().method() === "PUT") {
      putBody = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true, source: "app_meta" }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ enabled: false, source: "app_meta" }),
    });
  });

  await page.goto("/logs");
  const toggle = page.getByRole("switch", { name: "采集请求正文" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(putBody).toEqual({ enabled: true });
});
