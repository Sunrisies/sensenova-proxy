"use client";

import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { Monitor, Moon, Sun } from "lucide-react";

const ORDER = ["light", "dark", "system"] as const;
type ThemeName = (typeof ORDER)[number];

const META: Record<ThemeName, { label: string; Icon: typeof Sun }> = {
  light: { label: "浅色模式", Icon: Sun },
  dark: { label: "深色模式", Icon: Moon },
  system: { label: "跟随系统", Icon: Monitor },
};

/** 浅色 / 深色 / 跟随系统 三态循环切换，持久化由 next-themes 负责 */
export function ThemeToggle({ className = "" }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  // 服务端快照恒为 false：水合前不依赖具体主题渲染，避免 hydration mismatch
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  const current: ThemeName = ORDER.includes(theme as ThemeName) ? (theme as ThemeName) : "system";
  // 水合前固定渲染 system 图标：服务端拿不到 localStorage 里的主题，
  // 若直接用 theme 会导致服务端 Monitor、客户端 Moon 的 hydration mismatch。
  const display: ThemeName = mounted ? current : "system";
  const { Icon } = META[display];
  const label = mounted ? `主题：${META[display].label}，点击切换` : "切换主题";

  return (
    <button
      type="button"
      aria-label={label}
      title={mounted ? META[display].label : "切换主题"}
      data-theme={mounted ? display : undefined}
      onClick={() => {
        const next = ORDER[(ORDER.indexOf(current) + 1) % ORDER.length];
        setTheme(next);
      }}
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${className}`}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}
