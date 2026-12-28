export interface CreditRates {
  /** 未命中缓存的输入 token */
  input: number;
  /** 命中缓存的输入 token */
  cacheRead: number;
  /** 输出 token */
  output: number;
}

/**
 * 商汤 Token Plan 积分费率的初始标定值（积分/token）。
 * 由 platform.sensenova.cn 的 tokenplan/usage-records 逐笔账单实测反推，公式与 total_credits 误差为 0。
 * 运行时会被后台自动校准（credit-calibration.ts）的结果覆盖；这些值作为初始/兜底。
 * 计费口径：credits = (prompt_tokens - cached_tokens) * input + cached_tokens * cacheRead + completion_tokens * output
 * （prompt_tokens 含缓存命中部分；与非流式/流式 usage 字段一致）
 */
const MODEL_RATES: Record<string, CreditRates> = {
  'sensenova-6.9-flash': { input: 0.0052, cacheRead: 0.000104, output: 0.0104 },
  'sensenova-6.8-flash-lite': { input: 0.002, cacheRead: 0.0004, output: 0.002 },
  'deepseek-flash': { input: 0.004, cacheRead: 0.00008, output: 0.008 },
};

// 未收录的模型先按 6.9-flash 费率估算（同属通用积分池，偏保守）
const FALLBACK_RATES: CreditRates = MODEL_RATES['sensenova-6.9-flash'];

// 运行时校准结果（从数据库 app_meta 载入；服务端写入，客户端模块里为空）
let calibratedRates: Record<string, CreditRates> = {};

export function setCalibratedCreditRates(rates: Record<string, CreditRates>): void {
  calibratedRates = rates;
}

export function getCalibratedCreditRates(): Record<string, CreditRates> {
  return calibratedRates;
}

export function getDefaultCreditRates(): Record<string, CreditRates> {
  return MODEL_RATES;
}

export function getFallbackCreditRates(): CreditRates {
  return FALLBACK_RATES;
}

export function getKnownCreditRates(): Record<string, CreditRates> {
  return { ...MODEL_RATES, ...calibratedRates };
}

export function getModelCreditRates(model: string | undefined): { rates: CreditRates; calibrated: boolean } {
  const calibrated = model ? calibratedRates[model] : undefined;
  if (calibrated) return { rates: calibrated, calibrated: true };
  const known = model ? MODEL_RATES[model] : undefined;
  return known ? { rates: known, calibrated: true } : { rates: FALLBACK_RATES, calibrated: false };
}

export function hasKnownCreditRates(model: string | undefined): boolean {
  return Boolean(model && (calibratedRates[model] || MODEL_RATES[model]));
}

export function estimateCredits(
  model: string | undefined,
  promptTokens: number | undefined,
  cachedTokens: number | undefined,
  completionTokens: number | undefined,
): number | undefined {
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  if (prompt <= 0 && completion <= 0) return undefined;
  const rates = model && (calibratedRates[model] || MODEL_RATES[model]) || FALLBACK_RATES;
  const cached = Math.min(Math.max(cachedTokens ?? 0, 0), prompt);
  const uncached = prompt - cached;
  const credits = uncached * rates.input + cached * rates.cacheRead + completion * rates.output;
  return Number(credits.toFixed(6));
}
