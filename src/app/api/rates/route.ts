import { NextResponse } from 'next/server';
import { getCreditRateCalibration, getLoggedModels } from '@/lib/db';
import { getDefaultCreditRates, getFallbackCreditRates, setCalibratedCreditRates, type CreditRates } from '@/lib/credits';

export const dynamic = 'force-dynamic';

type CreditRateInfo = CreditRates & { calibrated: boolean; source: 'auto' | 'builtin' | 'estimated' };

export async function GET() {
  const { rates: calibratedRates, calibratedAt } = await getCreditRateCalibration();
  // 与数据库保持同步（手动校准/多实例后内存缓存可能落后）
  setCalibratedCreditRates(calibratedRates);
  const defaults = getDefaultCreditRates();
  const fallback = getFallbackCreditRates();
  const logged = await getLoggedModels();
  const models = new Set([...Object.keys(defaults), ...Object.keys(calibratedRates), ...logged]);
  const rates: Record<string, CreditRateInfo> = {};
  for (const model of models) {
    const calibrated = calibratedRates[model];
    if (calibrated) {
      rates[model] = { ...calibrated, calibrated: true, source: 'auto' };
      continue;
    }
    const builtin = defaults[model];
    if (builtin) {
      rates[model] = { ...builtin, calibrated: true, source: 'builtin' };
      continue;
    }
    rates[model] = { ...fallback, calibrated: false, source: 'estimated' };
  }
  return NextResponse.json({
    calibrated_at: calibratedAt,
    base_model: 'sensenova-6.9-flash',
    base: fallback,
    rates,
  });
}
