"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import {
  LayoutDashboard,
  Network,
  KeyRound,
  FlaskConical,
  ChartColumnBig,
  Coins,
  ScrollText,
  HeartPulse,
  Menu,
  X,
} from "lucide-react";
import { ThemeToggle } from "@/components/theme-toggle";
import { HostBadge } from "@/components/host-badge";

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'dev';

const NAV_ITEMS = [
  { href: "/", label: "仪表盘", icon: LayoutDashboard, section: "概览" },
  { href: "/stats", label: "用量统计", icon: ChartColumnBig, section: "概览" },
  { href: "/rates", label: "模型积分比", icon: Coins, section: "概览" },
  { href: "/endpoints", label: "端点管理", icon: Network, section: "配置" },
  { href: "/keys", label: "代理 Key", icon: KeyRound, section: "配置" },
  { href: "/test", label: "测试", icon: FlaskConical, section: "诊断" },
  { href: "/logs", label: "实时日志", icon: ScrollText, section: "诊断" },
] as const;

interface StatusSnapshot {
  total: number;
  healthy: number;
  unhealthy: number;
}

export function AdminNav({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  // 窄屏（< md）抽屉式菜单的开合状态；md 及以上始终展示桌面侧栏，不受影响
  const [mobileOpen, setMobileOpen] = useState(false);

  const isLoginPage = pathname === "/login";

  useEffect(() => {
    if (isLoginPage) return;
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch("/api/status", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setStatus({ total: data.total ?? 0, healthy: data.healthy ?? 0, unhealthy: data.unhealthy ?? 0 });
      } catch {
        // 静默失败，保留上次的值
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [isLoginPage]);

  if (isLoginPage) return <>{children}</>;

  return (
    <div className="flex min-h-screen">
      {/* 桌面端侧栏：md 及以上保持原有布局 */}
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-border bg-card md:flex">
        <NavPanel status={status} onNavigate={() => {}} />
      </aside>

      {/*
        窄屏抽屉：仅 < md 显示，点击导航项后收起。
        基于 @base-ui/react Dialog：自带 role="dialog" / aria-modal、焦点圈禁、
        Esc 与遮罩点击关闭、关闭后焦点还原到触发按钮，并将背景内容置为 inert。
      */}
      <Dialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/50 md:hidden" />
          <Dialog.Popup
            id="mobile-nav-panel"
            aria-modal="true"
            className="fixed inset-y-0 left-0 z-50 flex w-[min(20rem,88vw)] max-w-full flex-col overflow-y-auto border-r border-border bg-card shadow-xl outline-none md:hidden"
          >
            <Dialog.Title className="sr-only">导航菜单</Dialog.Title>
            <NavPanel status={status} onNavigate={() => setMobileOpen(false)} />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 窄屏顶栏：品牌 + 汉堡按钮 */}
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b border-border bg-background/80 px-3 backdrop-blur-md md:hidden">
          <button
            type="button"
            onClick={() => setMobileOpen((open) => !open)}
            aria-label={mobileOpen ? "关闭菜单" : "打开菜单"}
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav-panel"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
          <BrandMark />
          <span className="ml-auto flex items-center gap-1.5">
            <ThemeToggle />
            <HostBadge />
          </span>
        </header>

        {/* 桌面端顶栏：面包屑 + 主题切换 + 主机徽标 */}
        <header className="sticky top-0 z-20 hidden h-14 shrink-0 items-center justify-between border-b border-border bg-background/80 px-6 backdrop-blur-md md:flex">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>Home</span>
            <span className="text-muted-foreground/50">/</span>
            <span className="font-medium text-foreground">{pageTitle(pathname)}</span>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <ThemeToggle />
            <HostBadge className="px-2" />
          </div>
        </header>

        <main className="flex-1 px-3 py-3 md:px-4 md:py-4">{children}</main>
      </div>
    </div>
  );
}

/** 侧栏 / 抽屉共用的导航内容（品牌 + 分组菜单 + 总览 KPI） */
function NavPanel({ status, onNavigate }: { status: StatusSnapshot | null; onNavigate: () => void }) {
  return (
    <>
      <Link href="/" onClick={onNavigate} className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border px-4">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-indigo-600 text-white shadow-sm">
          <span className="text-[13px] font-bold">N</span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            SenseNova <span className="text-primary">Proxy</span>
          </div>
          <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Admin Console</div>
        </div>
      </Link>

      <nav aria-label="主导航" className="min-h-0 flex-1 overflow-y-auto px-3 py-4">
        {groupNavItems(NAV_ITEMS).map(({ section, items }) => (
          <div key={section} className="mb-4">
            <div className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {section}
            </div>
            <div className="space-y-0.5">
              {items.map((item) => (
                <NavLink key={item.href} href={item.href} icon={item.icon} onNavigate={onNavigate}>
                  {item.label}
                </NavLink>
              ))}
            </div>
          </div>
        ))}
      </nav>

      {/* KPI 区块 */}
      <div className="shrink-0 border-t border-border bg-gradient-to-b from-card to-muted/60 p-3">
        <div className="mb-2.5 flex items-center justify-between px-0.5">
          <div className="flex items-center gap-1.5">
            <HeartPulse className="h-3.5 w-3.5 text-emerald-500" strokeWidth={2.5} />
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">总览</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
            <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">Running</span>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <KpiBox label="端点" value={status?.total} tone="slate" />
          <KpiBox label="健康" value={status?.healthy} tone="emerald" />
          <KpiBox label="异常" value={status?.unhealthy} tone={status?.unhealthy ? "rose" : "emerald"} />
        </div>
        <div className="mt-2 px-0.5 text-right">
          <span className="font-mono text-[11px] text-muted-foreground">v{APP_VERSION}</span>
        </div>
      </div>
    </>
  );
}

function BrandMark() {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-indigo-600 text-white shadow-sm">
        <span className="text-[13px] font-bold">N</span>
      </span>
      <div className="min-w-0">
        <div className="truncate text-[13px] font-semibold tracking-tight text-foreground">
          SenseNova <span className="text-primary">Proxy</span>
        </div>
      </div>
    </div>
  );
}

function KpiBox({ label, value, tone }: { label: string; value?: number; tone: "slate" | "emerald" | "rose" }) {
  const toneMap = {
    slate: "text-foreground",
    emerald: "text-emerald-600 dark:text-emerald-400",
    rose: "text-rose-600 dark:text-rose-400",
  } as const;
  return (
    <div className="rounded-lg bg-background px-1.5 py-1.5 text-center ring-1 ring-border/70">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={`text-base font-semibold tabular-nums leading-tight ${toneMap[tone]}`}>
        {value ?? "-"}
      </div>
    </div>
  );
}

function groupNavItems(items: readonly (typeof NAV_ITEMS)[number][]) {
  type NavItem = (typeof NAV_ITEMS)[number];
  const sections: { section: string; items: NavItem[] }[] = [];
  for (const item of items) {
    const last = sections[sections.length - 1];
    if (last && last.section === item.section) last.items.push(item);
    else sections.push({ section: item.section, items: [item] });
  }
  return sections;
}

function pageTitle(pathname: string) {
  const match = NAV_ITEMS.find((item) => pathname === item.href || (item.href !== "/" && pathname.startsWith(item.href)));
  return match?.label ?? "仪表盘";
}

function NavLink({
  href,
  children,
  icon: Icon,
  onNavigate,
}: {
  href: string;
  children: React.ReactNode;
  icon: React.ComponentType<{ className?: string }>;
  onNavigate: () => void;
}) {
  const pathname = usePathname();
  const isActive = pathname === href || (href !== "/" && pathname.startsWith(href));
  return (
    <Link
      href={href}
      onClick={onNavigate}
      className={`group flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors ${
        isActive
          ? "bg-accent font-medium text-accent-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground"
      }`}
    >
      <Icon className={`h-4 w-4 ${isActive ? "text-primary" : "text-muted-foreground group-hover:text-foreground"}`} />
      {children}
    </Link>
  );
}
