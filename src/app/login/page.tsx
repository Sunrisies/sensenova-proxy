"use client";

import { FormEvent, useState } from "react";
import { AlertCircle, Check, Eye, EyeOff, KeyRound, Loader2, Lock, ShieldCheck, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ThemeToggle } from "@/components/theme-toggle";

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || "dev";

const ERROR_MESSAGES: Record<string, string> = {
  "Invalid credentials": "用户名或密码不正确，请检查后重试",
  "Admin credentials are not configured": "服务端未配置管理员账号，请联系部署人员",
};

const FEATURES = [
  { title: "自动故障转移", desc: "多端点健康检查，异常时自动切换" },
  { title: "代理 Key 隔离", desc: "按 Key × 模型独立并发槽位" },
  { title: "用量与积分", desc: "实时日志、Token 与积分统计" },
];

export default function LoginPage() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = typeof data.error === "string" ? data.error : "";
        setError(ERROR_MESSAGES[message] || message || `登录失败（${response.status}）`);
        return;
      }
      window.location.replace(new URL("/", window.location.origin).toString());
    } catch {
      setError("无法连接服务，请确认服务已启动后重试");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background p-4 sm:p-6">
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div className="absolute -left-32 -top-32 h-96 w-96 rounded-full bg-primary/15 blur-3xl" />
        <div className="absolute -bottom-40 -right-24 h-[28rem] w-[28rem] rounded-full bg-sky-500/10 blur-3xl" />
        <div
          className="absolute inset-0 opacity-[0.035] dark:opacity-[0.06]"
          style={{
            backgroundImage:
              "linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)",
            backgroundSize: "44px 44px",
            maskImage: "radial-gradient(ellipse at center, black 30%, transparent 75%)",
            WebkitMaskImage: "radial-gradient(ellipse at center, black 30%, transparent 75%)",
          }}
        />
      </div>

      <div className="absolute right-4 top-4 z-10 sm:right-6 sm:top-6">
        <ThemeToggle className="rounded-xl border border-border bg-card/80 backdrop-blur" />
      </div>

      <div className="relative z-10 w-full max-w-4xl overflow-hidden rounded-2xl border border-border bg-card shadow-xl shadow-primary/5">
        <div className="grid md:grid-cols-[1.05fr_1fr]">
          <section className="relative hidden flex-col justify-between overflow-hidden bg-gradient-to-br from-indigo-600 via-indigo-600 to-violet-700 p-8 text-white md:flex">
            <div aria-hidden className="pointer-events-none absolute inset-0">
              <div className="absolute -right-16 -top-16 h-56 w-56 rounded-full bg-white/10 blur-2xl" />
              <div className="absolute -bottom-20 -left-10 h-64 w-64 rounded-full bg-violet-400/20 blur-3xl" />
            </div>

            <div className="relative">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 text-lg font-bold shadow-inner ring-1 ring-white/20">
                  N
                </span>
                <div>
                  <div className="text-base font-semibold tracking-tight">SenseNova Proxy</div>
                  <div className="text-[11px] uppercase tracking-[0.18em] text-indigo-200">Admin Console</div>
                </div>
              </div>

              <h2 className="mt-10 text-2xl font-semibold leading-snug tracking-tight">
                统一管理你的<br />AI 模型代理网关
              </h2>
              <p className="mt-2 max-w-xs text-sm text-indigo-100/80">
                端点调度、代理 Key、并发隔离与用量统计，一个控制台全部搞定。
              </p>

              <ul className="mt-8 space-y-3">
                {FEATURES.map((feature) => (
                  <li key={feature.title} className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/15">
                      <Check className="h-3 w-3" strokeWidth={3} />
                    </span>
                    <div>
                      <div className="text-sm font-medium">{feature.title}</div>
                      <div className="text-xs text-indigo-100/75">{feature.desc}</div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            <div className="relative mt-8 flex items-center justify-between text-[11px] text-indigo-200/80">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5" />
                仅限授权管理员访问
              </span>
              <span className="font-mono">v{APP_VERSION}</span>
            </div>
          </section>

          <section className="flex flex-col justify-center p-6 sm:p-8">
            <div className="mb-6 flex items-center gap-3 md:hidden">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-indigo-600 text-sm font-bold text-white shadow-sm">
                N
              </span>
              <div>
                <div className="text-sm font-semibold tracking-tight">
                  SenseNova <span className="text-primary">Proxy</span>
                </div>
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Admin Console</div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <KeyRound className="h-[18px] w-[18px]" />
              </span>
              <div>
                <h1 className="text-xl font-semibold tracking-tight">登录管理后台</h1>
                <p className="text-xs text-muted-foreground">使用管理员账号继续</p>
              </div>
            </div>

            <form onSubmit={submit} className="mt-6 space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="login-username">用户名</Label>
                <div className="relative">
                  <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="login-username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    autoFocus
                    placeholder="请输入管理员用户名"
                    className="h-11 rounded-xl pl-9"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="login-password">密码</Label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="current-password"
                    placeholder="请输入密码"
                    className="h-11 rounded-xl pl-9 pr-10"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPassword((value) => !value)}
                    className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {error ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              ) : null}

              <Button type="submit" className="h-11 w-full rounded-xl text-sm" disabled={loading}>
                {loading ? (
                  <>
                    <Loader2 className="animate-spin" />
                    登录中...
                  </>
                ) : (
                  "登录"
                )}
              </Button>
            </form>

            <p className="mt-6 text-center text-[11px] text-muted-foreground">
              连续 5 次登录失败将锁定 15 分钟
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}
