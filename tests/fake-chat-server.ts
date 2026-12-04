/**
 * A fake chat-completions server for the cloud provider tests (M1a phase 5). Loopback only, on an
 * ephemeral port, closed after each test. It records every request it receives, so tests can
 * prove that nothing at all reached it.
 *
 * It models the providers' **documented** API shapes; it is not evidence of their real behaviour.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";

export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

export type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
) => void | Promise<void>;

export interface FakeServer {
  /** Origin, e.g. http://127.0.0.1:5123 */
  readonly origin: string;
  readonly seen: SeenRequest[];
}

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

export async function fakeChatServer(handler: Handler): Promise<FakeServer> {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      void handler(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

export function json(
  res: http.ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(value));
}

/**
 * A non-streamed chat completion. Passing `usage` explicitly, even as `undefined`, replaces the
 * default usage; an explicit `undefined` leaves the field out.
 */
export function completion(
  content: string | null,
  finish: string | null = "stop",
  ...rest: [usage?: unknown]
): Record<string, unknown> {
  const usage =
    rest.length === 0 ? { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } : rest[0];
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1_764_806_400,
    model: "fake-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
    ...(usage === undefined ? {} : { usage }),
  };
}

/** A streamed chunk with one delta. */
export function chunk(
  delta: Record<string, unknown>,
  finish: string | null = null,
): Record<string, unknown> {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

/** The final usage-only chunk sent when stream_options.include_usage is set. */
export function usageChunk(prompt: number, completionTokens: number): Record<string, unknown> {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completionTokens },
  };
}

/**
 * Write raw SSE text pieces one by one (a few ms apart), then end unless `end` is false.
 * Use `events()` to build the pieces.
 */
export function sse(res: http.ServerResponse, pieces: readonly string[], end = true): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let i = 0;
  const next = () => {
    if (res.destroyed) return;
    if (i < pieces.length) {
      res.write(pieces[i++]);
      setTimeout(next, 2);
    } else if (end) {
      res.end();
    }
  };
  next();
}

/** `data: <json>\n\n` for each value; strings are sent verbatim as the data field. */
export function events(...values: unknown[]): string[] {
  return values.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`);
}
