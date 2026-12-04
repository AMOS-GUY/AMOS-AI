/** The provider-neutral SSE reader (ADR-039). */
import { describe, expect, it } from "vitest";
import { AmosError } from "../core/errors.ts";
import { sseData } from "./sse.ts";

async function* bytes(...pieces: string[]): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const p of pieces) yield encoder.encode(p);
}

async function read(pieces: string[], max = 1024): Promise<string[]> {
  const out: string[] = [];
  for await (const d of sseData(bytes(...pieces), max)) out.push(d);
  return out;
}

describe("sseData", () => {
  it("yields each event's data, joining multi-line data with a newline", async () => {
    expect(await read(["data: a\n\ndata: b\ndata: c\n\n"])).toEqual(["a", "b\nc"]);
  });

  it("accepts LF, CRLF and CR line endings, including CRLF split across chunks", async () => {
    expect(await read(["data: a\r\n\r\ndata: b\r", "\n\r\ndata: c\r\rdata:d\n\n"])).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("keeps a split CRLF together across an empty chunk, so an event is not cut in two", async () => {
    expect(await read(["data: a\r", "", "\ndata: b\n\n"])).toEqual(["a\nb"]);
  });

  it("ignores comments, other fields and data split across chunks byte by byte", async () => {
    const text = ': keep-alive\n\nevent: message\nid: 7\nretry: 10\ndata: {"x":1}\n\n';
    expect(await read([...text])).toEqual(['{"x":1}']);
  });

  it("decodes multi-byte UTF-8 split across chunks", async () => {
    const encoded = new TextEncoder().encode("data: 你好\n\n");
    async function* split(): AsyncGenerator<Uint8Array> {
      for (const b of encoded) yield Uint8Array.of(b);
    }
    const out: string[] = [];
    for await (const d of sseData(split(), 1024)) out.push(d);
    expect(out).toEqual(["你好"]);
  });

  it("discards an event left open when the stream ends", async () => {
    expect(await read(["data: complete\n\ndata: half"])).toEqual(["complete"]);
    expect(await read(["data: no blank line\n"])).toEqual([]);
  });

  it("refuses a line longer than the limit instead of buffering it", async () => {
    await expect(read([`data: ${"x".repeat(2_000)}`], 1_024)).rejects.toBeInstanceOf(AmosError);
  });
});
