"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface ProxyKey {
  id: string;
  name: string;
  key_hash?: string;
  masked_key_display?: string;
  secret_available?: boolean;
  allowed_models: string[];
  endpoint_group: string;
  max_concurrent: number;
  enabled: boolean;
  created_at: number;
}
interface PendingConfirm {
  title: string;
  description: string;
  confirmText: string;
  destructive?: boolean;
  run: () => Promise<void> | void;
}
interface ModelResponse { data: string[]; endpoint_count: number; failures: string[]; }

function formatCreatedAt(ts: number) {
  if (!ts) return "—";
  const date = new Date(ts * 1000);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export default function KeysPage() {
  const [keys, setKeys] = useState<ProxyKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ id: string; secret: string; name?: string } | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [form, setForm] = useState({ name: "", endpoint_group: "default", max_concurrent: 1 });
  const [models, setModels] = useState<string[]>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [unrestricted, setUnrestricted] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const load = () => fetch("/api/proxy-keys")
    .then(res => res.json())
    .then(data => { setKeys(Array.isArray(data) ? data : []); })
    .catch(() => toast.error("获取代理 Key 失败"))
    .finally(() => setLoading(false));
  useEffect(() => { load(); }, []);

  async function loadModels(group = form.endpoint_group, extra: string[] = []) {
    setModelsLoading(true); setModelError(null);
    try {
      const res = await fetch(`/api/proxy-keys/models?endpoint_group=${encodeURIComponent(group.trim() || "default")}`);
      const data = await res.json() as ModelResponse;
      if (!res.ok) throw new Error(data as unknown as string);
      setModels(Array.from(new Set([...data.data, ...extra])));
      if (!data.data.length) setModelError(data.endpoint_count ? "该端点组没有返回任何模型" : "该端点组没有已启用端点");
      if (data.failures.length) toast.warning(`部分端点模型读取失败：${data.failures.join("；")}`);
    } catch (error) { setModels(extra); setModelError(error instanceof Error ? error.message : "加载模型失败"); }
    finally { setModelsLoading(false); }
  }

  function resetForm() { setForm({ name: "", endpoint_group: "default", max_concurrent: 1 }); setModels([]); setSelectedModels([]); setUnrestricted(false); setModelQuery(""); setModelError(null); }
  function toggleModel(model: string) { setSelectedModels(current => current.includes(model) ? current.filter(value => value !== model) : [...current, model]); }
  function openEdit(key: ProxyKey) {
    setEditingId(key.id);
    setForm({ name: key.name, endpoint_group: key.endpoint_group, max_concurrent: key.max_concurrent });
    setSelectedModels(key.allowed_models);
    setUnrestricted(key.allowed_models.length === 0);
    setModelQuery("");
    setModelError(null);
    setModels(key.allowed_models);
    setOpen(true);
    loadModels(key.endpoint_group, key.allowed_models);
  }

  async function copyText(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      toast.success("已复制到剪贴板");
      window.setTimeout(() => setCopiedId(current => (current === id ? null : current)), 1600);
    } catch {
      toast.error("复制失败，请手动选中密钥复制");
    }
  }

  async function submit() {
    try {
      if (!form.name.trim()) throw new Error("请输入 Key 名称");
      if (!unrestricted && selectedModels.length === 0) throw new Error("请至少选择一个模型，或选择“不限制模型”");
      const payload = { name: form.name.trim(), allowed_models: unrestricted ? [] : selectedModels, endpoint_group: form.endpoint_group, max_concurrent: form.max_concurrent };
      const res = await fetch(editingId ? `/api/proxy-keys/${editingId}` : "/api/proxy-keys", { method: editingId ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await res.json(); if (!res.ok) throw new Error(data.error);
      if (editingId) {
        toast.success("代理 Key 已更新");
      } else {
        setIssued({ id: data.id, secret: data.secret, name: data.name });
        setRevealed(current => ({ ...current, [data.id]: data.secret }));
      }
      setOpen(false); setEditingId(null); resetForm(); load();
    } catch (error) { toast.error(error instanceof Error ? error.message : (editingId ? "更新失败" : "创建失败")); }
  }

  function requestRemove(key: ProxyKey) {
    setPendingConfirm({
      title: `删除「${key.name}」`,
      description: "删除后该 Key 立即失效，使用它的客户端会收到 401。此操作不可撤销。",
      confirmText: "删除",
      destructive: true,
      run: async () => {
        const res = await fetch(`/api/proxy-keys/${key.id}`, { method: "DELETE" });
        if (!res.ok) { toast.error("删除失败"); return; }
        setIssued(current => (current && current.id === key.id ? null : current));
        setRevealed(current => { const next = { ...current }; delete next[key.id]; return next; });
        toast.success("代理 Key 已删除");
        load();
      },
    });
  }

  async function toggleEnabled(key: ProxyKey) {
    const next = !key.enabled;
    try {
      const res = await fetch(`/api/proxy-keys/${key.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      toast.success(next ? `「${key.name}」已启用` : `「${key.name}」已停用`);
      load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  async function copySecret(key: ProxyKey) {
    const cached = revealed[key.id];
    if (cached) { await copyText(key.id, cached); return; }
    try {
      const res = await fetch(`/api/proxy-keys/${key.id}/secret`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setRevealed(current => ({ ...current, [key.id]: data.secret }));
      await copyText(key.id, data.secret);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "复制失败");
    }
  }

  async function toggleReveal(key: ProxyKey) {
    if (revealed[key.id]) {
      setRevealed(current => { const next = { ...current }; delete next[key.id]; return next; });
      return;
    }
    try {
      const res = await fetch(`/api/proxy-keys/${key.id}/secret`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setRevealed(current => ({ ...current, [key.id]: data.secret }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "获取密钥失败");
    }
  }

  function rotateSecret(key: ProxyKey) {
    setPendingConfirm({
      title: `重新生成「${key.name}」的密钥`,
      description: "旧密钥会立即失效，使用该 Key 的客户端需要换成新密钥。明文之后仍可随时查看和复制。",
      confirmText: "重新生成",
      destructive: true,
      run: async () => {
        const res = await fetch(`/api/proxy-keys/${key.id}/secret`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setIssued({ id: key.id, secret: data.secret, name: key.name });
        setRevealed(current => ({ ...current, [key.id]: data.secret }));
        toast.success("已重新生成密钥");
        load();
      },
    });
  }

  async function runPendingConfirm() {
    if (!pendingConfirm) return;
    setConfirmBusy(true);
    try {
      await pendingConfirm.run();
      setPendingConfirm(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setConfirmBusy(false);
    }
  }

  const visibleModels = models.filter(model => model.toLowerCase().includes(modelQuery.toLowerCase()));
  const filteredKeys = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return keys;
    return keys.filter(key =>
      key.name.toLowerCase().includes(q)
      || key.endpoint_group.toLowerCase().includes(q)
      || (key.masked_key_display || key.key_hash || "").toLowerCase().includes(q)
    );
  }, [keys, query]);

  const recoverableCount = keys.filter(key => key.secret_available).length;
  const legacyCount = keys.length - recoverableCount;

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-4 border-b pb-5 md:flex-row md:items-end md:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <KeyRound className="size-[18px]" />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">代理 Key</h1>
              <p className="mt-0.5 text-xs text-muted-foreground">
                单实例模式：每个 Key × 模型独立并发槽位；满额时立即返回 429。
              </p>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="搜索名称 / 端点组"
              className="w-48 pl-8"
            />
          </div>
          <Dialog
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              if (next && !editingId) { resetForm(); loadModels("default"); }
              else if (!next) { setEditingId(null); }
            }}
          >
            <DialogTrigger render={<Button><Plus />创建代理 Key</Button>} />
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>{editingId ? "编辑代理 Key" : "创建代理 Key"}</DialogTitle>
              </DialogHeader>
              <div className="space-y-4 pt-1">
                <div className="space-y-1.5">
                  <Label>名称</Label>
                  <Input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="例如：代码业务" />
                </div>
                <div className="space-y-1.5">
                  <Label>端点组</Label>
                  <div className="flex gap-2">
                    <Input value={form.endpoint_group} onChange={e => setForm({ ...form, endpoint_group: e.target.value })} placeholder="default" />
                    <Button type="button" variant="outline" size="icon" onClick={() => loadModels()} disabled={modelsLoading}>
                      {modelsLoading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                    </Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">切换端点组后点击刷新，加载该组已启用端点实际提供的模型。</p>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>允许模型</Label>
                    <button
                      type="button"
                      className="text-xs text-primary hover:underline"
                      onClick={() => { setUnrestricted(!unrestricted); if (!unrestricted) setSelectedModels([]); }}
                    >
                      {unrestricted ? "已选：不限制模型（点击改为选择模型）" : "选择模型（点击改为不限制）"}
                    </button>
                  </div>
                  {unrestricted ? (
                    <div className="rounded-lg border border-dashed bg-muted/40 p-3 text-sm text-muted-foreground">
                      允许此端点组的全部模型；后续上游新增模型也可直接调用。
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-lg border">
                      <div className="flex items-center gap-2 border-b bg-muted/30 px-2">
                        <Search className="size-4 text-muted-foreground" />
                        <Input className="border-0 shadow-none focus-visible:ring-0" value={modelQuery} onChange={e => setModelQuery(e.target.value)} placeholder="搜索模型" />
                      </div>
                      <div className="max-h-48 overflow-y-auto p-1">
                        {modelsLoading ? (
                          <div className="flex justify-center py-6"><Loader2 className="animate-spin" /></div>
                        ) : modelError ? (
                          <div className="p-3 text-sm text-destructive">{modelError}</div>
                        ) : (
                          visibleModels.map(model => (
                            <button
                              type="button"
                              key={model}
                              onClick={() => toggleModel(model)}
                              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                            >
                              <span className={`grid size-4 place-items-center rounded border ${selectedModels.includes(model) ? "border-primary bg-primary text-primary-foreground" : "bg-background"}`}>
                                {selectedModels.includes(model) && <Check className="size-3" />}
                              </span>
                              {model}
                            </button>
                          ))
                        )}
                        {!modelsLoading && !modelError && visibleModels.length === 0 && (
                          <p className="p-3 text-sm text-muted-foreground">没有匹配的模型</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label>每模型最大并发</Label>
                  <Input type="number" min="1" value={form.max_concurrent} onChange={e => setForm({ ...form, max_concurrent: Math.max(1, Number(e.target.value) || 1) })} />
                </div>
                <Button className="w-full" onClick={submit}>{editingId ? "保存修改" : "生成 Key"}</Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <StatTile label="全部 Key" value={keys.length} />
        <StatTile label="可查看复制" value={recoverableCount} tone="emerald" icon={<ShieldCheck className="size-3.5" />} />
        <StatTile label="待重新生成" value={legacyCount} tone={legacyCount ? "amber" : "slate"} icon={<ShieldAlert className="size-3.5" />} />
      </div>

      {issued && (
        <Card className="overflow-hidden border-amber-300/80 bg-gradient-to-r from-amber-50 via-amber-50/80 to-background dark:border-amber-500/30 dark:from-amber-500/10 dark:via-amber-500/5">
          <CardContent className="flex flex-col gap-2 p-3 md:flex-row md:items-center">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300">
              <KeyRound className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-sm text-amber-950 dark:text-amber-100">
                  {issued.name ? `「${issued.name}」密钥已生成` : "密钥已生成"}
                </b>
                <Badge variant="outline" className="h-[18px] border-amber-400/50 px-1.5 text-[10px] text-amber-800 dark:text-amber-200">请复制保存</Badge>
              </div>
              <code className="mt-1.5 block truncate rounded-lg border border-amber-200/80 bg-card/90 px-2.5 py-1.5 font-mono text-xs text-foreground dark:border-amber-500/20" title={issued.secret}>
                {issued.secret}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="sm" onClick={() => copyText("issued", issued.secret)}>
                {copiedId === "issued" ? <Check /> : <Copy />}
                {copiedId === "issued" ? "已复制" : "复制密钥"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setIssued(null)}>关闭</Button>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {filteredKeys.map(key => {
          const shown = revealed[key.id];
          const canRecover = Boolean(key.secret_available);
          const modelsPreview = key.allowed_models.slice(0, 2);
          const modelsRest = key.allowed_models.length - modelsPreview.length;
          return (
            <Card key={key.id} className="py-0 transition-shadow hover:shadow-md">
              <CardContent className="p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <b className="truncate text-sm font-semibold tracking-tight" title={key.name}>{key.name}</b>
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${key.enabled ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
                      title={key.enabled ? "启用" : "停用"}
                    />
                  </div>
                  <div className="flex shrink-0 items-center">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => toggleEnabled(key)}
                      title={key.enabled ? "点击停用该 Key" : "点击启用该 Key"}
                      className={key.enabled ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}
                    >
                      {key.enabled ? <Power /> : <PowerOff />}
                    </Button>
                    <Button variant="ghost" size="icon-xs" onClick={() => openEdit(key)} title="编辑"><Pencil /></Button>
                    <Button variant="ghost" size="icon-xs" className="text-destructive" onClick={() => requestRemove(key)} title="删除"><Trash2 /></Button>
                  </div>
                </div>

                <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
                  <Badge variant="secondary" className="h-[18px] px-1.5 text-[10px]">{key.endpoint_group}</Badge>
                  {!key.enabled && <Badge variant="outline" className="h-[18px] px-1.5 text-[10px] text-muted-foreground">已停用</Badge>}
                  <span className="tabular-nums">{formatCreatedAt(key.created_at)}</span>
                </div>

                <div className={`mt-2 rounded-lg border px-2.5 py-1.5 ${canRecover ? "border-border bg-muted/40" : "border-dashed border-amber-300/70 bg-amber-50/50 dark:border-amber-500/20 dark:bg-amber-500/5"}`}>
                  <div className="flex items-center gap-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/90" title={shown || key.masked_key_display || key.key_hash}>
                      {shown || key.masked_key_display || key.key_hash}
                    </code>
                    {canRecover ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button size="xs" variant="outline" onClick={() => toggleReveal(key)} title={shown ? "隐藏明文" : "查看明文"}>
                          {shown ? <EyeOff /> : <Eye />}
                        </Button>
                        <Button size="xs" onClick={() => copySecret(key)} title="复制密钥">
                          {copiedId === key.id ? <Check /> : <Copy />}
                          {copiedId === key.id ? "已复制" : "复制"}
                        </Button>
                      </div>
                    ) : (
                      <Button size="xs" variant="outline" onClick={() => rotateSecret(key)} title="旧 Key 无法找回明文，重新生成后旧密钥立即失效" className="shrink-0 border-amber-400/60 text-amber-800 dark:text-amber-200">
                        <RefreshCw />重新生成
                      </Button>
                    )}
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                  <span>并发 <b className="font-medium text-foreground">{key.max_concurrent}</b></span>
                  <span className="text-muted-foreground/40">·</span>
                  {key.allowed_models.length === 0 ? (
                    <span>允许全部模型</span>
                  ) : (
                    <span className="flex min-w-0 items-center gap-1">
                      {modelsPreview.map(model => (
                        <Badge key={model} variant="secondary" className="h-[18px] max-w-32 truncate px-1.5 text-[10px] font-normal" title={model}>{model}</Badge>
                      ))}
                      {modelsRest > 0 && (
                        <span className="text-muted-foreground" title={key.allowed_models.join("、")}>+{modelsRest}</span>
                      )}
                    </span>
                  )}
                  {!canRecover && <span className="text-amber-700 dark:text-amber-300">旧 Key</span>}
                </div>
              </CardContent>
            </Card>
          );
        })}

        {loading && keys.length === 0 && (
          <div className="rounded-2xl border border-dashed py-16 text-center text-sm text-muted-foreground sm:col-span-2 xl:col-span-3 2xl:col-span-4">
            <Loader2 className="mx-auto size-5 animate-spin" />
            <p className="mt-3">正在加载代理 Key…</p>
          </div>
        )}
        {!loading && keys.length === 0 && (
          <div className="rounded-2xl border border-dashed py-16 text-center sm:col-span-2 xl:col-span-3 2xl:col-span-4">
            <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
              <KeyRound className="size-5" />
            </div>
            <p className="mt-3 text-sm font-medium">尚未创建虚拟代理 Key</p>
            <p className="mt-1 text-xs text-muted-foreground">旧的 <code className="font-mono">PROXY_API_KEYS</code> 仍可继续使用。</p>
            <Button className="mt-4" onClick={() => { resetForm(); loadModels("default"); setOpen(true); }}>
              <Plus />创建第一个 Key
            </Button>
          </div>
        )}
        {keys.length > 0 && filteredKeys.length === 0 && (
          <div className="rounded-2xl border border-dashed py-12 text-center text-sm text-muted-foreground sm:col-span-2 xl:col-span-3 2xl:col-span-4">
            没有匹配「{query}」的 Key
          </div>
        )}
      </div>

      <Dialog open={Boolean(pendingConfirm)} onOpenChange={(next) => { if (!next && !confirmBusy) setPendingConfirm(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{pendingConfirm?.title}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{pendingConfirm?.description}</p>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" disabled={confirmBusy} onClick={() => setPendingConfirm(null)}>取消</Button>
            <Button
              variant={pendingConfirm?.destructive ? "destructive" : "default"}
              disabled={confirmBusy}
              onClick={runPendingConfirm}
            >
              {confirmBusy ? <Loader2 className="animate-spin" /> : null}
              {pendingConfirm?.confirmText ?? "确定"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StatTile({
  label,
  value,
  tone = "slate",
  icon,
}: {
  label: string;
  value: number;
  tone?: "slate" | "emerald" | "amber";
  icon?: ReactNode;
}) {
  const toneMap = {
    slate: "text-foreground",
    emerald: "text-emerald-600 dark:text-emerald-400",
    amber: "text-amber-600 dark:text-amber-400",
  } as const;
  return (
    <div className="flex flex-col gap-0.5 rounded-xl border bg-card px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
      <div className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className={`text-lg font-semibold tabular-nums leading-tight ${toneMap[tone]}`}>{value}</div>
    </div>
  );
}
