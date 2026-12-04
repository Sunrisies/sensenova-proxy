"use client";

import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CheckCircle2,
  Copy,
  FileText,
  Loader2,
  Play,
  Radio,
  Trash2,
  Trophy,
  XCircle,
  Zap,
} from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";

interface Endpoint {
  id: string;
  name: string;
  url: string;
  priority: number;
  weight: number;
  enabled: boolean;
  healthy: boolean;
  api_key?: string;
}
interface Model {
  id: string;
  name?: string;
}
interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  token_estimated?: boolean;
}
interface BenchmarkRoundResult {
  round: number;
  success: boolean;
  duration_ms: number;
  ttfb_ms?: number;
  status?: number;
  error?: string;
}
interface BenchmarkModelResult {
  model: string;
  rounds: number;
  success: number;
  failed: number;
  success_rate: number;
  avg_duration_ms?: number;
  min_duration_ms?: number;
  avg_ttfb_ms?: number;
  recommended: boolean;
  last_error?: string;
  details: BenchmarkRoundResult[];
}
interface BenchmarkResponse {
  endpoint_id: string;
  endpoint_name: string;
  rounds: number;
  concurrency: number;
  stream: boolean;
  model_count: number;
  models: BenchmarkModelResult[];
}
interface TestRecord {
  id: string;
  endpointName: string;
  model: string;
  stream: boolean;
  status: "running" | "success" | "error";
  content: string;
  duration?: number;
  ttfb?: number;
  usage?: Usage;
  error?: string;
  timestamp: Date;
}

function token(value?: number) {
  return value == null ? "-" : value.toLocaleString();
}
function usageLabel(usage?: Usage) {
  return usage?.token_estimated ? "本地估算" : "上游真实 Usage";
}

export default function TestPage() {
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [selectedEndpoint, setSelectedEndpoint] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [loadingEndpoints, setLoadingEndpoints] = useState(true);
  const [loadingModels, setLoadingModels] = useState(false);
  const [streamMode, setStreamMode] = useState(true);
  const [testing, setTesting] = useState(false);
  const [history, setHistory] = useState<TestRecord[]>([]);
  const [benchmarking, setBenchmarking] = useState(false);
  const [benchmark, setBenchmark] = useState<BenchmarkResponse | null>(null);
  const outputRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch("/api/endpoints")
      .then((res) => res.json())
      .then(setEndpoints)
      .catch(() => toast.error("获取端点失败"))
      .finally(() => setLoadingEndpoints(false));
  }, []);
  useEffect(() => {
    if (!selectedEndpoint) return;
    let active = true;
    const loadModels = async () => {
      setLoadingModels(true);
      try {
        const res = await fetch(`/api/endpoints/${selectedEndpoint}/models`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "获取模型失败");
        const list =
          data.data.filter(
            (model: Model) => model.id !== "sensenova-6.7-flash-lite",
          ) ??
          data.filter(
            (model: Model) => model.id !== "sensenova-6.7-flash-lite",
          );
        if (active) {
          setModels(list);
          setSelectedModel(list[0]?.id ?? "");
        }
      } catch (error) {
        if (active)
          toast.error(error instanceof Error ? error.message : "获取模型失败");
      } finally {
        if (active) setLoadingModels(false);
      }
    };
    void loadModels();
    return () => {
      active = false;
    };
  }, [selectedEndpoint]);

  function updateRecord(id: string, patch: Partial<TestRecord>) {
    setHistory((prev) =>
      prev.map((record) =>
        record.id === id ? { ...record, ...patch } : record,
      ),
    );
  }

  async function runTest() {
    if (!selectedEndpoint || !selectedModel)
      return toast.error("请选择端点和模型");
    const endpoint = endpoints.find((item) => item.id === selectedEndpoint);
    const id = crypto.randomUUID();
    const started = Date.now();
    setHistory((prev) => [
      {
        id,
        endpointName: endpoint?.name ?? "未知端点",
        model: selectedModel,
        stream: streamMode,
        status: "running",
        content: "",
        timestamp: new Date(),
      },
      ...prev,
    ]);
    setTesting(true);
    let partialContent = "";
    try {
      const res = await fetch(`/api/endpoints/${selectedEndpoint}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: selectedModel, stream: streamMode }),
      });
      if (!streamMode) {
        const data = await res.json();
        updateRecord(id, {
          status: data.success ? "success" : "error",
          content: data.content || "",
          error: data.error,
          duration: data.duration,
          usage: data.usage,
        });
        if (!data.success) toast.error(data.error || `HTTP ${res.status}`);
        return;
      }
      if (!res.ok) {
        const data = await res.json();
        updateRecord(id, {
          status: "error",
          error: data.error || `HTTP ${res.status}`,
          content: data.error || "",
          duration: Date.now() - started,
        });
        return;
      }
      const reader = res.body?.getReader();
      if (!reader) throw new Error("响应没有内容");
      const decoder = new TextDecoder();
      let buffer = "";
      let usage: Usage | undefined;
      let ttfb: number | undefined;
      const consume = (line: string) => {
        if (!line.startsWith("data:")) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") return;
        try {
          const event = JSON.parse(raw);
          if (event.test_result) {
            usage = event.test_result.usage;
            updateRecord(id, {
              usage,
              duration: event.test_result.duration,
              ttfb: event.test_result.ttfb,
            });
            return;
          }
          const delta = event.choices?.[0]?.delta?.content;
          if (typeof delta === "string") {
            if (ttfb === undefined) ttfb = Date.now() - started;
            partialContent += delta;
            updateRecord(id, { content: partialContent, ttfb });
          }
        } catch {
          /* partial SSE event */
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(consume);
      }
      buffer += decoder.decode();
      buffer.split("\n").forEach(consume);
      updateRecord(id, {
        status: "success",
        content: partialContent,
        duration: Date.now() - started,
        ttfb,
        usage,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "测试失败";
      updateRecord(id, {
        status: "error",
        error: message,
        content: partialContent,
        duration: Date.now() - started,
      });
    } finally {
      setTesting(false);
    }
  }

  async function runBenchmark() {
    if (!selectedEndpoint) return toast.error("请选择端点");
    setBenchmarking(true);
    try {
      const res = await fetch(`/api/endpoints/${selectedEndpoint}/benchmark`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rounds: 3, concurrency: 3, stream: streamMode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "基准测试失败");
      setBenchmark(data as BenchmarkResponse);
      toast.success(`完成：${data.model_count ?? data.models?.length ?? 0} 个模型`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "基准测试失败");
    } finally {
      setBenchmarking(false);
    }
  }

  function useBenchmarkModel(model: string) {
    setSelectedModel(model);
    toast.success(`已选用 ${model}`);
  }

  const endpoint = endpoints.find((item) => item.id === selectedEndpoint);
  return (
    <div className="min-h-[calc(100vh-7rem)] space-y-4 rounded-2xl bg-muted/50 p-4 text-foreground">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-border pb-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            模型连通性测试
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            验证指定 Key、模型和流式响应，记录保留在当前会话
          </p>
        </div>
        <Badge
          variant="outline"
          className="gap-1 border-sky-200 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300"
        >
          <Radio className="h-3 w-3" />
          实时输出
        </Badge>
      </div>
      <Card className="border-border bg-card py-0 shadow-sm">
        <CardContent className="p-3">
          <div className="grid gap-3 lg:grid-cols-[1.2fr_1.4fr_auto_auto_auto] lg:items-end">
            <div>
              <label className="mb-1 block text-[11px] font-semibold uppercase text-muted-foreground">
                端点 / Key
              </label>
              <Select
                value={selectedEndpoint}
                onValueChange={(value) => {
                  setSelectedEndpoint(value ?? "");
                  setModels([]);
                  setSelectedModel("");
                  setBenchmark(null);
                }}
              >
                <SelectTrigger>
                  <SelectValue
                    placeholder={loadingEndpoints ? "加载中..." : "选择端点"}
                  />
                </SelectTrigger>
                <SelectContent>
                  {endpoints.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      <span className="flex items-center gap-2">
                        <i
                          className={`h-2 w-2 rounded-full ${item.healthy ? "bg-emerald-400" : "bg-rose-400"}`}
                        />
                        {item.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold uppercase text-muted-foreground">
                模型{" "}
                {loadingModels && (
                  <span className="ml-1 text-sky-600 dark:text-sky-400">自动加载中...</span>
                )}
              </label>
              <Select
                value={selectedModel}
                onValueChange={(value) => setSelectedModel(value ?? "")}
                disabled={!models.length || loadingModels}
              >
                <SelectTrigger>
                  <SelectValue
                    placeholder={loadingModels ? "正在获取模型" : "选择模型"}
                  />
                </SelectTrigger>
                <SelectContent>
                  {models.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.name || item.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-semibold uppercase text-muted-foreground">
                响应方式
              </label>
              <div className="flex h-8 rounded-md border border-border bg-card p-0.5">
                <Button
                  size="xs"
                  variant={streamMode ? "secondary" : "ghost"}
                  onClick={() => setStreamMode(true)}
                >
                  <Zap />
                  流式
                </Button>
                <Button
                  size="xs"
                  variant={!streamMode ? "secondary" : "ghost"}
                  onClick={() => setStreamMode(false)}
                >
                  <FileText />
                  普通
                </Button>
              </div>
            </div>
            <Button onClick={runTest} disabled={testing || !selectedModel}>
              <Play />
              {testing ? "测试中..." : "运行测试"}
            </Button>
            <Button variant="outline" onClick={runBenchmark} disabled={benchmarking || !selectedEndpoint}>
              <Trophy />
              {benchmarking ? "测速中..." : "一键基准测试"}
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-border pt-2 text-[11px] text-muted-foreground">
            <span>
              地址{" "}
              <b className="font-medium text-muted-foreground">
                {endpoint?.url || "未选择"}
              </b>
            </span>
            <span>
              模型列表{" "}
              <b className="font-medium text-muted-foreground">
                {loadingModels ? "加载中" : `${models.length} 个`}
              </b>
            </span>
            <span>Key 仅用于服务端请求，不在页面展示</span>
            <Button
              variant="ghost"
              size="xs"
              className="ml-auto h-5 text-muted-foreground"
              onClick={() => setHistory([])}
              disabled={!history.length}
            >
              <Trash2 />
              清空记录
            </Button>
          </div>
        </CardContent>
      </Card>
      {benchmark && <BenchmarkTable data={benchmark} onUse={useBenchmarkModel} />}
      <div ref={outputRef} className="space-y-3">
        {history.length === 0 ? (
          <Card className="border-dashed border-border bg-card py-0">
            <CardContent className="py-16 text-center text-sm text-muted-foreground">
              选择端点后模型会自动加载，准备好后运行测试
            </CardContent>
          </Card>
        ) : (
          history.map((record) => (
            <TestResult key={record.id} record={record} />
          ))
        )}
      </div>
    </div>
  );
}

function formatBenchmarkMs(value?: number) {
  return value == null ? "-" : `${value} ms`;
}

function BenchmarkTable({ data, onUse }: { data: BenchmarkResponse; onUse: (model: string) => void }) {
  return (
    <Card className="border-border bg-card py-0 shadow-sm">
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="flex items-center gap-2">
            <Trophy className="h-4 w-4 text-amber-500" />
            <b className="text-sm text-foreground">模型基准测试</b>
            <Badge variant="outline" className="text-[11px]">{data.endpoint_name}</Badge>
          </div>
          <span className="text-[11px] text-muted-foreground">
            {data.rounds} 轮 · 并发 {data.concurrency} · {data.stream ? "流式" : "非流式"} · {data.models.length} 个模型
          </span>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16">排名</TableHead>
                <TableHead>模型</TableHead>
                <TableHead>成功率</TableHead>
                <TableHead>平均耗时</TableHead>
                <TableHead>最小耗时</TableHead>
                <TableHead>平均首字</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.models.map((model, index) => (
                <TableRow key={model.model} className={model.recommended ? "bg-emerald-50/70 dark:bg-emerald-500/10" : undefined}>
                  <TableCell className="font-semibold">
                    {index + 1}
                    {model.recommended && (
                      <span className="ml-1 text-[10px] text-emerald-600 dark:text-emerald-400">推荐</span>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {model.model}
                    {model.last_error && (
                      <div className="max-w-[260px] truncate text-[10px] text-rose-500" title={model.last_error}>
                        {model.last_error}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <span className={model.success_rate === 1 ? "text-emerald-600 dark:text-emerald-400" : model.success_rate >= 0.5 ? "text-amber-600 dark:text-amber-400" : "text-rose-600 dark:text-rose-400"}>
                      {(model.success_rate * 100).toFixed(0)}%
                    </span>
                    <span className="ml-1 text-[10px] text-muted-foreground">({model.success}/{model.rounds})</span>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{formatBenchmarkMs(model.avg_duration_ms)}</TableCell>
                  <TableCell className="text-muted-foreground">{formatBenchmarkMs(model.min_duration_ms)}</TableCell>
                  <TableCell className="text-muted-foreground">{formatBenchmarkMs(model.avg_ttfb_ms)}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard.writeText(model.model)
                            .then(() => toast.success("已复制模型名"))
                            .catch(() => toast.error("复制失败"));
                        }}
                      >
                        <Copy />
                        复制
                      </Button>
                      <Button size="xs" variant={model.recommended ? "default" : "outline"} onClick={() => onUse(model.model)}>
                        使用
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

function TestResult({ record }: { record: TestRecord }) {
  const success = record.status === "success";
  return (
    <Card className="overflow-hidden border-border bg-card py-0 shadow-sm">
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            {record.status === "running" ? (
              <Loader2 className="h-4 w-4 animate-spin text-sky-600 dark:text-sky-400" />
            ) : success ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <XCircle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
            )}
            <b className="truncate text-sm text-foreground">{record.model}</b>
            <Badge variant="outline" className="text-[11px]">
              {record.endpointName}
            </Badge>
            <Badge
              variant={record.stream ? "default" : "secondary"}
              className="text-[11px]"
            >
              {record.stream ? "流式" : "普通"}
            </Badge>
            <Badge
              variant={record.status === "error" ? "destructive" : "outline"}
              className="text-[11px]"
            >
              {record.status === "running"
                ? "运行中"
                : success
                  ? "成功 · 200"
                  : "失败"}
            </Badge>
          </div>
          <span className="text-[11px] text-muted-foreground">
            {record.timestamp.toLocaleTimeString("zh-CN")}
          </span>
        </div>
        <div className="grid gap-3 p-3 lg:grid-cols-[1.3fr_.7fr]">
          <div className="min-h-40 rounded-md bg-[#101820] p-3 font-mono text-sm leading-6 text-emerald-300">
            <pre className="whitespace-pre-wrap break-words">
              {record.content ||
                (record.status === "running"
                  ? "等待上游响应..."
                  : "无输出内容")}
              {record.status === "running" && (
                <span className="ml-1 inline-block h-4 w-1 animate-pulse bg-emerald-300" />
              )}
            </pre>
          </div>
          <div className="grid grid-cols-2 overflow-hidden rounded-md border border-border bg-muted/50">
            <Metric
              label="首字延迟"
              value={record.ttfb == null ? "-" : `${record.ttfb} ms`}
            />
            <Metric
              label="总耗时"
              value={
                record.duration == null
                  ? "-"
                  : `${(record.duration / 1000).toFixed(2)} s`
              }
            />
            <Metric
              label="输入 Token"
              value={token(record.usage?.prompt_tokens)}
            />
            <Metric
              label="输出 Token"
              value={token(record.usage?.completion_tokens)}
            />
            <Metric
              label="总 Token"
              value={token(record.usage?.total_tokens)}
            />
            <Metric
              label="数据来源"
              value={record.usage ? usageLabel(record.usage) : "-"}
            />
          </div>
        </div>
        {record.error && (
          <div className="border-t border-rose-100 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {record.error}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-b border-r border-border bg-card p-2.5">
      <span className="block text-[11px] text-muted-foreground">{label}</span>
      <b className="mt-1 block text-sm text-foreground">{value}</b>
    </div>
  );
}
