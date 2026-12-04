import { test, expect } from "playwright/test";
import {
  BODY_CAPTURE_LIMIT_BYTES,
  captureRequestBody,
  isTextLikeContentType,
  parseCaptureEnv,
  truncateUtf8,
} from "../src/lib/capture";

test.describe("正文采集纯函数", () => {
  test("env 解析：显式开关，未设置返回 null", () => {
    expect(parseCaptureEnv("1")).toBe(true);
    expect(parseCaptureEnv("true")).toBe(true);
    expect(parseCaptureEnv("0")).toBe(false);
    expect(parseCaptureEnv("false")).toBe(false);
    expect(parseCaptureEnv(undefined)).toBeNull();
    expect(parseCaptureEnv("maybe")).toBeNull();
  });

  test("Content-Type：只接受文本类", () => {
    expect(isTextLikeContentType("application/json; charset=utf-8")).toBe(true);
    expect(isTextLikeContentType("application/problem+json")).toBe(true);
    expect(isTextLikeContentType("text/plain")).toBe(true);
    expect(isTextLikeContentType("image/png")).toBe(false);
    expect(isTextLikeContentType("application/octet-stream")).toBe(false);
    expect(isTextLikeContentType(null)).toBe(true);
  });

  test("超长正文按 UTF-8 边界截断，不产生乱码", () => {
    const ascii = "a".repeat(BODY_CAPTURE_LIMIT_BYTES + 100);
    const asciiResult = truncateUtf8(ascii);
    expect(asciiResult.truncated).toBe(true);
    expect(asciiResult.bytes).toBe(BODY_CAPTURE_LIMIT_BYTES + 100);
    expect(asciiResult.text.length).toBe(BODY_CAPTURE_LIMIT_BYTES);

    // “中”占 3 字节，maxBytes=4 会落在第二个字符中间，应回退到完整字符
    const chinese = truncateUtf8("中中中", 4);
    expect(chinese.truncated).toBe(true);
    expect(chinese.text).toBe("中");
    expect(chinese.text).not.toContain("\uFFFD");
  });

  test("captureRequestBody：JSON 保存文本，二进制不保存内容", () => {
    const json = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
    const jsonBody = new TextEncoder().encode(json).buffer as ArrayBuffer;
    const captured = captureRequestBody(jsonBody, "application/json");
    expect(captured.request_body).toBe(json);
    expect(captured.request_bytes).toBe(jsonBody.byteLength);
    expect(captured.request_truncated).toBe(false);

    const binary = new Uint8Array([0xff, 0xfe, 0xfd]).buffer as ArrayBuffer;
    const skipped = captureRequestBody(binary, "image/png");
    expect(skipped.request_body).toBeNull();
    expect(skipped.request_bytes).toBe(3);
  });
});
