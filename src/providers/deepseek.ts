import type { ProviderConfig } from "../config/schema.ts";
import type { ModelProvider, ProviderErrorKind } from "../core/provider.ts";
import {
  type ChatDialect,
  type ChatProviderDeps,
  createChatCompletionsProvider,
  type FinishMapping,
} from "./chat-completions.ts";

/**
 * DeepSeek provider (M1a phase 5, ADR-039). Uses DeepSeek's chat-completions API, as described in
 * its public documentation and **verified only against a fake server**. No real DeepSeek request
 * has been made; phase 6 must confirm each assumption below with your key and within the budget.
 *
 * DeepSeek specifics (documentation, unverified):
 *  - baseUrl `https://api.deepseek.com`; POST /chat/completions; GET /models.
 *  - HTTP 402 means insufficient balance (`quota`); 422 invalid parameters; 503 server overloaded.
 *  - finish_reason `insufficient_system_resource` means the answer was cut short by the service.
 *  - Streams may contain `: keep-alive` comment lines while a request is queued.
 *  - `deepseek-reasoner` returns `reasoning_content`. AMOS never returns it, but counts it toward
 *    the client-side output stop; `completion_tokens` is assumed to include reasoning tokens.
 *  - Usage may include prompt-cache hit/miss counts. AMOS charges every prompt token at the full
 *    input price, which can only over-charge (safe direction).
 */
export const DEEPSEEK_DIALECT: ChatDialect = Object.freeze({
  kind: "deepseek",
  name: "DeepSeek",
  // Thinking is on by default (official docs, 2026-12-05) and the docs do not say that max_tokens
  // bounds the chain of thought, so AMOS turns it off (ADR-040).
  requestExtras: Object.freeze({ thinking: Object.freeze({ type: "disabled" }) }),
  errorKind(status: number, _code: string | undefined): ProviderErrorKind {
    if (status === 401 || status === 403) return "auth";
    if (status === 402) return "quota";
    if (status === 408) return "timeout";
    if (status === 429) return "rate_limited";
    if (status === 503) return "unavailable";
    if (status >= 500) return "server";
    return "invalid_request"; // 400, 404, 422 and other 4xx
  },
  finishReason(reason: string): FinishMapping {
    if (reason === "stop" || reason === "length" || reason === "content_filter") return reason;
    if (reason === "insufficient_system_resource") return { error: "unavailable" };
    if (reason === "tool_calls") return { error: "invalid_request" }; // AMOS sends no tools
    return null;
  },
});

export function createDeepSeekProvider(
  id: string,
  config: ProviderConfig,
  deps: ChatProviderDeps,
): ModelProvider {
  return createChatCompletionsProvider(id, config, deps, DEEPSEEK_DIALECT);
}
