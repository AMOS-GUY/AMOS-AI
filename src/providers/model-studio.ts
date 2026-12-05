import type { ProviderConfig } from "../config/schema.ts";
import type { ModelProvider, ProviderErrorKind } from "../core/provider.ts";
import {
  type ChatDialect,
  type ChatProviderDeps,
  createChatCompletionsProvider,
  type FinishMapping,
} from "./chat-completions.ts";

/**
 * Alibaba Cloud Model Studio (Qwen) provider (M1a phase 5, ADR-039), through Model Studio's
 * OpenAI-compatible mode, as described in its public documentation and **verified only against a
 * fake server**. No real Model Studio request has been made; phase 6 must confirm each assumption
 * below with your key and within the budget.
 *
 * Model Studio specifics (documentation, unverified):
 *  - baseUrl is region-specific and includes the compatible-mode path, e.g.
 *    `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` (international) or
 *    `https://dashscope.aliyuncs.com/compatible-mode/v1` (China). Use the one for your account.
 *  - Usage in streams arrives only when `stream_options.include_usage` is set, in a final chunk
 *    with an empty `choices` array.
 *  - Content moderation rejects a request with HTTP 400 and the error code
 *    `data_inspection_failed`; an overdue account uses `Arrearage`.
 *  - Qwen3 "thinking" models return `reasoning_content`, billed as output. AMOS sends no
 *    `enable_thinking` parameter (unverified on every model) and relies on the client-side stop,
 *    which counts reasoning text, and on settlement from reported usage. Whether thinking is
 *    bounded by max_tokens is unverified (ADR-035 residual risk); phase 6 must check it.
 */
const CONTENT_FILTER_CODES = new Set(["data_inspection_failed", "DataInspectionFailed"]);
const QUOTA_CODES = new Set(["Arrearage", "insufficient_quota"]);
const AUTH_CODES = new Set(["InvalidApiKey", "invalid_api_key"]);

export const MODEL_STUDIO_DIALECT: ChatDialect = Object.freeze({
  kind: "model-studio",
  name: "Model Studio",
  // Some Qwen models think by default (official docs, 2026-12-05) and the docs do not say that
  // max_tokens bounds thinking output, so AMOS turns it off explicitly (ADR-040).
  requestExtras: Object.freeze({ enable_thinking: false }),
  errorKind(status: number, code: string | undefined): ProviderErrorKind {
    if (code !== undefined) {
      if (CONTENT_FILTER_CODES.has(code)) return "content_filter";
      if (QUOTA_CODES.has(code)) return "quota";
      if (AUTH_CODES.has(code)) return "auth";
    }
    if (status === 401 || status === 403) return "auth";
    if (status === 408) return "timeout";
    if (status === 429) return "rate_limited";
    if (status === 503) return "unavailable";
    if (status >= 500) return "server";
    return "invalid_request";
  },
  finishReason(reason: string): FinishMapping {
    if (reason === "stop" || reason === "length" || reason === "content_filter") return reason;
    if (reason === "tool_calls") return { error: "invalid_request" }; // AMOS sends no tools
    return null;
  },
});

export function createModelStudioProvider(
  id: string,
  config: ProviderConfig,
  deps: ChatProviderDeps,
): ModelProvider {
  return createChatCompletionsProvider(id, config, deps, MODEL_STUDIO_DIALECT);
}
