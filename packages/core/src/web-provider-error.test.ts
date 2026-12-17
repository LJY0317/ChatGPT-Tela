import { describe, expect, test } from "bun:test";
import { webProviderFailureReason } from "./web-provider-error";

describe("webProviderFailureReason", () => {
  test("classifies Korean and English message delivery timeouts into message_delivery_timed_out", () => {
    expect(webProviderFailureReason("메시지 전송 시간이 초과되었습니다. 다시 시도하세요.")).toBe("message_delivery_timed_out");
    expect(webProviderFailureReason("메시지 전송 시간 초과")).toBe("message_delivery_timed_out");
    expect(webProviderFailureReason("Message delivery timed out. Please try again.")).toBe("message_delivery_timed_out");
    expect(webProviderFailureReason("Message send timed out. Please try again.")).toBe("message_delivery_timed_out");
    expect(webProviderFailureReason("Timed out sending your message")).toBe("message_delivery_timed_out");
  });

  test("does not over-classify generic timeouts or unrelated provider errors", () => {
    expect(webProviderFailureReason("Request timed out")).toBe("other_provider_error");
    expect(webProviderFailureReason("메시지 전송에 실패했습니다.")).toBe("other_provider_error");
    expect(webProviderFailureReason("Something went wrong. Please try again.")).toBe("other_provider_error");
    expect(webProviderFailureReason(undefined)).toBe("detail_unavailable");
  });
});
