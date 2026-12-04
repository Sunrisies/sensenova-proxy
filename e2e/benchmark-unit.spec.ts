import { test, expect } from "playwright/test";
import { rankBenchmarkResults, summarizeBenchmarkModel } from "../src/lib/benchmark";

test.describe("基准测试排序", () => {
  test("100% 成功率优先，再按平均耗时；只推荐第一个", () => {
    const fast = summarizeBenchmarkModel("fast", [
      { round: 1, success: true, duration_ms: 100, ttfb_ms: 20 },
      { round: 2, success: true, duration_ms: 120, ttfb_ms: 30 },
      { round: 3, success: true, duration_ms: 110, ttfb_ms: 25 },
    ]);
    const slow = summarizeBenchmarkModel("slow", [
      { round: 1, success: true, duration_ms: 300, ttfb_ms: 50 },
      { round: 2, success: true, duration_ms: 320, ttfb_ms: 60 },
      { round: 3, success: true, duration_ms: 310, ttfb_ms: 55 },
    ]);
    const flaky = summarizeBenchmarkModel("flaky", [
      { round: 1, success: true, duration_ms: 80 },
      { round: 2, success: false, duration_ms: 90, error: "HTTP 500" },
      { round: 3, success: true, duration_ms: 85 },
    ]);

    const ranked = rankBenchmarkResults([flaky, slow, fast]);
    expect(ranked.map((item) => item.model)).toEqual(["fast", "slow", "flaky"]);
    expect(ranked[0].recommended).toBe(true);
    expect(ranked[1].recommended).toBe(false);
    expect(ranked[2].recommended).toBe(false);
    expect(ranked[2].success_rate).toBeCloseTo(2 / 3);
    expect(ranked[2].last_error).toBe("HTTP 500");
  });

  test("全部失败时没有推荐模型", () => {
    const failed = summarizeBenchmarkModel("bad", [
      { round: 1, success: false, duration_ms: 10, error: "network" },
      { round: 2, success: false, duration_ms: 12, error: "network" },
    ]);
    const ranked = rankBenchmarkResults([failed]);
    expect(ranked[0].recommended).toBe(false);
    expect(ranked[0].avg_duration_ms).toBeUndefined();
  });
});
