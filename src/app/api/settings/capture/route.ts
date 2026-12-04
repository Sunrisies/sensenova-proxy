import { NextRequest, NextResponse } from 'next/server';
import { getCaptureConfig, setCaptureEnabled } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json(await getCaptureConfig(true));
}

export async function PUT(request: NextRequest) {
  const body = await request.json().catch(() => null) as { enabled?: unknown } | null;
  if (!body || typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled must be a boolean' }, { status: 400 });
  }
  await setCaptureEnabled(body.enabled);
  return NextResponse.json(await getCaptureConfig(true));
}
