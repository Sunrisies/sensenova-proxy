"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  LayoutDashboard,
  Network,
  KeyRound,
  FlaskConical,
  ChartColumnBig,
  ScrollText,
  HeartPulse,
  Menu,
  X,
} from "lucide-react";

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'dev';

const NAV_ITEMS = [
  { href: "/", label: "仪表盘", icon: LayoutDashboard, section: "概览" },
  { href: "/stats", label: "用量统计", icon: ChartColumnBig, section: "概览" },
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

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileOpen]);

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
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 border-r border-slate-200 bg-white md:block">
        <NavPanel status={status} onNavigate={() => {}} />
      </aside>

      {/* 窄屏抽屉：仅 < md 显示，点击导航项后收起 */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div
            className="absolute inset-0 bg-slate-900/50"
            aria-hidden="true"
            onClick={() => setMobileOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 flex w-[min(20rem,88vw)] max-w-full flex-col overflow-y-auto border-r border-slate-200 bg-white shadow-xl">
            <NavPanel status={status} onNavigate={() => setMobileOpen(false)} />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 窄屏顶栏：品牌 + 汉堡按钮 */}
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 bg-white/80 px-3 backdrop-blur-md md:hidden">
          <button
            type="button"
            onClick={() => setMobileOpen((open) => !open)}
            aria-label={mobileOpen ? "关闭菜单" : "打开菜单"}
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav-panel"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
          <BrandMark />
          <span className="ml-auto shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
            local:3000
          </span>
        </header>

        {/* 桌面端顶栏：面包屑 + 版本徽标 */}
        <header className="sticky top-0 z-20 hidden h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white/80 px-6 backdrop-blur-md md:flex">
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <span className="text-slate-400">Home</span>
            <span className="text-slate-300">/</span>
            <span className="font-medium text-slate-900">{pageTitle(pathname)}</span>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-slate-500">
              local:3000
            </span>
          </div>
        </header>

        <main className="flex-1 px-3 py-4 md:px-6 md:py-6">{children}</main>
      </div>
    </div>
  );
}

/** 侧栏 / 抽屉共用的导航内容（品牌 + 分组菜单 + 总览 KPI） */
function NavPanel({ status, onNavigate }: { status: StatusSnapshot | null; onNavigate: () => void }) {
  return (
    <>
      <Link href="/" onClick={onNavigate} className="flex h-14 shrink-0 items-center gap-2.5 border-b border-slate-200 px-4">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-indigo-600 text-white shadow-sm">
          <span className="text-[13px] font-bold">N</span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight text-slate-900">
            SenseNova <span className="text-indigo-600">Proxy</span>
          </div>
          <div className="text-[10px] uppercase tracking-wider text-slate-400">Admin Console</div>
        </div>
      </Link>

      <nav id="mobile-nav-panel" aria-label="主导航" className="min-h-0 flex-1 overflow-y-auto px-3 py-4">
        {groupNavItems(NAV_ITEMS).map(({ section, items }) => (
          <div key={section} className="mb-4">
            <div className="mb-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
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
      <div className="shrink-0 border-t border-slate-200 bg-gradient-to-b from-white to-slate-50/60 p-3">
        <div className="mb-2.5 flex items-center justify-between px-0.5">
          <div className="flex items-center gap-1.5">
            <HeartPulse className="h-3.5 w-3.5 text-emerald-500" strokeWidth={2.5} />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">总览</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
            <span className="text-[10px] font-medium text-emerald-600">Running</span>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <KpiBox label="端点" value={status?.total} tone="slate" />
          <KpiBox label="健康" value={status?.healthy} tone="emerald" />
          <KpiBox label="异常" value={status?.unhealthy} tone={status?.unhealthy ? "rose" : "emerald"} />
        </div>
        <div className="mt-2 px-0.5 text-right">
          <span className="font-mono text-[10px] text-slate-400">v{APP_VERSION}</span>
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
        <div className="truncate text-[13px] font-semibold tracking-tight text-slate-900">
          SenseNova <span className="text-indigo-600">Proxy</span>
        </div>
      </div>
    </div>
  );
}

function KpiBox({ label, value, tone }: { label: string; value?: number; tone: "slate" | "emerald" | "rose" }) {
  const toneMap = {
    slate: "text-slate-900",
    emerald: "text-emerald-600",
    rose: "text-rose-600",
  } as const;
  return (
    <div className="rounded-lg bg-white px-1.5 py-1.5 text-center ring-1 ring-slate-200/70">
      <div className="text-[10px] text-slate-400">{label}</div>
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
          ? "bg-indigo-50 font-medium text-indigo-700"
          : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
      }`}
    >
      <Icon className={`h-4 w-4 ${isActive ? "text-indigo-600" : "text-slate-400 group-hover:text-slate-600"}`} />
      {children}
    </Link>
  );
}
