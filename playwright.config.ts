import { defineConfig } from "playwright/test";

const PORT = 3100;
export const BASE_URL = `http://localhost:${PORT}`;
export const TEST_SESSION_SECRET = "e2e-test-session-secret-0123456789abcdef";

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
  ],
  webServer: {
    command: `npx next dev -p ${PORT}`,
    url: `${BASE_URL}/login`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    env: {
      ADMIN_SESSION_SECRET: TEST_SESSION_SECRET,
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "e2e-test-password",
      // 测试环境不连真实数据库；页面/API 失败时前端按空态渲染
      MYSQL_HOST: "127.0.0.1",
      MYSQL_PORT: "1",
      MYSQL_DATABASE: "e2e_unreachable",
      MYSQL_USER: "e2e",
      MYSQL_PASSWORD: "e2e",
      TOKEN_ENCRYPTION_KEY: "e2e-test-encryption-key-0123456789",
    },
  },
});
