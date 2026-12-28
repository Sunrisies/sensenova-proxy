/**
 * 商汤 /models 会列出、但不支持 /chat/completions 的模型（调用返回 404 model is not found）。
 * 测试页与基准测试过滤掉这些模型，避免把上游未开放的模型误报为失败。
 */
export const UNSUPPORTED_CHAT_MODELS = new Set([
  "sensenova-6.7-flash-lite",
  "sensenova-decision",
  "sensenova-u1.6-lite",
]);

export function isChatModelAvailable(modelId: string): boolean {
  return !UNSUPPORTED_CHAT_MODELS.has(modelId);
}
