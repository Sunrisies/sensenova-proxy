import { NextResponse } from 'next/server';
import { getRequestBody } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const detail = await getRequestBody(id);
  if (!detail) return NextResponse.json({ error: 'No captured request body' }, { status: 404 });
  return NextResponse.json(detail);
}
