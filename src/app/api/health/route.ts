import { NextResponse } from 'next/server';
import { pingDatabase } from '@/lib/db';

export const dynamic = 'force-dynamic';

// 轻量存活探针: 只做 DB ping, 不查端点健康。
// 健康信号 = 应用进程 + DB 可达; 上游端点健康由代理自身标记, 不在此门控,
// 否则 restart: unless-stopped 会在上游全挂时反复重启容器(无济于事)。
export async function GET() {
  const ok = await pingDatabase();
  return NextResponse.json(
    { ok, ts: Math.floor(Date.now() / 1000) },
    { status: ok ? 200 : 503 }
  );
}
