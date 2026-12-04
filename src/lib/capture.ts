import { isUtf8 } from "node:buffer";

/** 单条请求正文默认最多保存 4 MiB；可用 BODY_CAPTURE_LIMIT_BYTES 调整，硬上限 16 MiB。 */
const DEFAULT_BODY_CAPTURE_LIMIT_BYTES = 4 * 1024 * 1024;
const configuredBodyLimit = Number(process.env.BODY_CAPTURE_LIMIT_BYTES);
export const BODY_CAPTURE_LIMIT_BYTES =
  Number.isFinite(configuredBodyLimit) && configuredBodyLimit >= 64 * 1024
    ? Math.min(configuredBodyLimit, 16 * 1024 * 1024)
    : DEFAULT_BODY_CAPTURE_LIMIT_BYTES;

export type CapturedRequestBody = {
  request_body: string | null;
  request_bytes: number;
  request_truncated: boolean;
};

/** 解析 LOG_CAPTURE_BODY：null 表示未设置（交给 app_meta 决定）。 */
export function parseCaptureEnv(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}

/** 只采集文本类正文；未知 Content-Type 交给 UTF-8 校验兜底。 */
export function isTextLikeContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return true;
  const value = contentType.split(";")[0].trim().toLowerCase();
  return (
    value === "application/json" ||
    value === "application/x-ndjson" ||
    value.startsWith("text/") ||
    value.endsWith("+json")
  );
}

/**
 * 按 UTF-8 边界截断，避免把多字节字符切成乱码。
 * 返回的 bytes 是原始正文字节数，不是截断后的字节数。
 */
export function truncateUtf8(
  text: string,
  maxBytes = BODY_CAPTURE_LIMIT_BYTES,
): { text: string; bytes: number; truncated: boolean } {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= maxBytes) {
    return { text, bytes: encoded.length, truncated: false };
  }

  let cut = maxBytes;
  while (cut > 0 && (encoded[cut] & 0xc0) === 0x80) cut -= 1;

  return {
    text: encoded.subarray(0, cut).toString("utf8"),
    bytes: encoded.length,
    truncated: true,
  };
}

/**
 * 把请求 body 转成可落库的文本。
 * - 非文本 Content-Type / 非法 UTF-8：不保存内容，只记录字节数。
 * - 超长：按 UTF-8 边界截断，并标记 truncated。
 */
export function captureRequestBody(
  body: ArrayBuffer,
  contentType: string | null | undefined,
): CapturedRequestBody {
  const totalBytes = body.byteLength;
  if (!isTextLikeContentType(contentType)) {
    return { request_body: null, request_bytes: totalBytes, request_truncated: false };
  }

  const buffer = Buffer.from(body);
  if (!isUtf8(buffer)) {
    return { request_body: null, request_bytes: totalBytes, request_truncated: false };
  }

  const truncated = truncateUtf8(buffer.toString("utf8"));
  return {
    request_body: truncated.text,
    request_bytes: totalBytes,
    request_truncated: truncated.truncated,
  };
}
