import { NextResponse } from 'next/server';
import { calibrateCreditRates } from '@/lib/credit-calibration';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST() {
  try {
    const result = await calibrateCreditRates();
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '校准失败' }, { status: 500 });
  }
}
