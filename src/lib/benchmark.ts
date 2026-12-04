export interface BenchmarkRoundResult {
  round: number;
  success: boolean;
  duration_ms: number;
  ttfb_ms?: number;
  status?: number;
  error?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  audio_tokens?: number;
}

export interface BenchmarkModelSummary {
  model: string;
  rounds: number;
  success: number;
  failed: number;
  success_rate: number;
  avg_duration_ms?: number;
  min_duration_ms?: number;
  avg_ttfb_ms?: number;
  recommended: boolean;
  last_error?: string;
  details: BenchmarkRoundResult[];
}

function average(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

export function summarizeBenchmarkModel(model: string, details: BenchmarkRoundResult[]): BenchmarkModelSummary {
  const rounds = details.length;
  const successful = details.filter((detail) => detail.success);
  const success = successful.length;
  const failed = rounds - success;
  const durations = successful
    .map((detail) => detail.duration_ms)
    .filter((value) => Number.isFinite(value));
  const ttfb = successful
    .map((detail) => detail.ttfb_ms)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));

  return {
    model,
    rounds,
    success,
    failed,
    success_rate: rounds > 0 ? success / rounds : 0,
    avg_duration_ms: average(durations),
    min_duration_ms: durations.length > 0 ? Math.min(...durations) : undefined,
    avg_ttfb_ms: average(ttfb),
    recommended: false,
    last_error: details.find((detail) => !detail.success)?.error,
    details,
  };
}

/**
 * 排序规则：成功率优先（100% 的模型必须排在最前），再按平均耗时、
 * 平均首字、模型名排序；只把第一个“100% 成功且有耗时”的模型标为推荐。
 */
export function rankBenchmarkResults(results: BenchmarkModelSummary[]): BenchmarkModelSummary[] {
  const ranked = [...results].sort((a, b) => {
    if (a.success_rate !== b.success_rate) return b.success_rate - a.success_rate;
    const aDuration = a.avg_duration_ms ?? Number.POSITIVE_INFINITY;
    const bDuration = b.avg_duration_ms ?? Number.POSITIVE_INFINITY;
    if (aDuration !== bDuration) return aDuration - bDuration;
    const aTtfb = a.avg_ttfb_ms ?? Number.POSITIVE_INFINITY;
    const bTtfb = b.avg_ttfb_ms ?? Number.POSITIVE_INFINITY;
    if (aTtfb !== bTtfb) return aTtfb - bTtfb;
    return a.model.localeCompare(b.model);
  });

  const recommended = ranked.find(
    (result) => result.success_rate === 1 && result.avg_duration_ms !== undefined,
  );
  return ranked.map((result) => ({ ...result, recommended: result === recommended }));
}
