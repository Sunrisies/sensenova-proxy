"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * 显示当前访问的 host。SSR 阶段无法得知 host，服务端快照返回 null 并渲染
 * 占位符 "—"，客户端水合后再读 window.location.host，避免 hydration mismatch。
 * 历史遗留的 "local:" 前缀（如 local:3000）会被剥掉。
 */
export function HostBadge({ className = "" }: { className?: string }) {
  const host = useSyncExternalStore(
    subscribe,
    () => window.location.host.replace(/^local:/, ""),
    () => null,
  );

  return (
    <span data-testid="host-badge" className={`shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground ${className}`}>
      {host ?? "—"}
    </span>
  );
}
