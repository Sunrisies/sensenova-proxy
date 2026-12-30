import { NextResponse } from 'next/server';
import { getProxyKeyById, rotateProxyKeySecret } from '@/lib/db';
import { createProxyKeySecret } from '@/lib/proxy-access';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const key = await getProxyKeyById(id, true);
  if (!key) return NextResponse.json({ error: 'Proxy key not found' }, { status: 404 });
  if (!key.secret_available) return NextResponse.json({ error: '该 Key 的明文密钥无法找回（旧版本创建或加密密钥已变更），请重新生成密钥' }, { status: 410 });
  return NextResponse.json({ secret: key.secret_key });
}

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const secret = createProxyKeySecret();
    const key = await rotateProxyKeySecret(id, secret);
    if (!key) return NextResponse.json({ error: 'Proxy key not found' }, { status: 404 });
    return NextResponse.json({ ...key, secret });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Failed to regenerate proxy key' }, { status: 400 });
  }
}
