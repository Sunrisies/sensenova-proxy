import { NextResponse } from 'next/server';
import { deleteProxyKey, updateProxyKey } from '@/lib/db';

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const body = await request.json() as { name?: string; allowed_models?: string[]; endpoint_group?: string; max_concurrent?: number; enabled?: boolean };
    if (body.name !== undefined && !String(body.name).trim()) {
      return NextResponse.json({ error: 'name is required' }, { status: 400 });
    }
    const updated = await updateProxyKey(id, {
      name: body.name === undefined ? undefined : String(body.name).trim(),
      allowed_models: Array.isArray(body.allowed_models) ? body.allowed_models.filter(Boolean) : undefined,
      endpoint_group: body.endpoint_group === undefined ? undefined : String(body.endpoint_group),
      max_concurrent: body.max_concurrent === undefined ? undefined : Math.max(1, Math.floor(Number(body.max_concurrent)) || 1),
      enabled: body.enabled === undefined ? undefined : Boolean(body.enabled),
    });
    if (!updated) return NextResponse.json({ error: 'Proxy key not found' }, { status: 404 });
    return NextResponse.json(updated);
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Failed to update proxy key' }, { status: 400 }); }
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await deleteProxyKey(id))) return NextResponse.json({ error: 'Proxy key not found' }, { status: 404 });
  return NextResponse.json({ success: true });
}
