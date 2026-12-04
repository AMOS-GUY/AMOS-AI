import { AmosError } from "../core/errors.ts";

/**
 * A provider-neutral Server-Sent Events reader (ADR-027 allows shared helpers like this one).
 *
 * It turns a byte stream into the `data` payloads of SSE events, following the WHATWG event-stream
 * rules that chat APIs use in practice:
 *  - lines end in LF, CRLF or CR;
 *  - an empty line ends an event; several `data:` lines in one event are joined with "\n";
 *  - lines starting with ":" are comments (keep-alives) and are ignored, as are other fields
 *    (`event:`, `id:`, `retry:`), which AMOS does not use;
 *  - an event still open when the stream ends is discarded, as the specification says, so a
 *    connection cut mid-event never yields half a payload.
 *
 * A single line longer than `maxLineBytes` stops the read with a PROVIDER error rather than
 * buffering without limit.
 */
export async function* sseData(
  chunks: AsyncIterable<Uint8Array>,
  maxLineBytes: number,
): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  // A CR at the very end of a chunk may be the first half of CRLF; remember it.
  let pendingCr = false;

  const line = function* (text: string): Generator<string, void, undefined> {
    if (text === "") {
      if (data.length > 0) {
        const payload = data.join("\n");
        data = [];
        yield payload;
      }
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    if (field !== "data") return;
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    data.push(value);
  };

  for await (const bytes of chunks) {
    buffer += decoder.decode(bytes, { stream: true });
    // An empty chunk (or one holding only part of a multi-byte character) decides nothing: keep
    // waiting for the character after the CR, or a split CRLF would read as an extra blank line.
    if (buffer === "") continue;
    if (pendingCr && buffer.startsWith("\n")) buffer = buffer.slice(1);
    pendingCr = false;
    for (;;) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (match === null) break;
      if (match[0] === "\r" && match.index === buffer.length - 1) {
        // Could be CRLF split across chunks: treat the CR as the end of the line now and skip a
        // leading LF in the next chunk.
        pendingCr = true;
      }
      const text = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      yield* line(text);
    }
    if (Buffer.byteLength(buffer) > maxLineBytes) {
      throw new AmosError("PROVIDER", "The provider sent an oversized stream line.", {
        details: { kind: "server" },
      });
    }
  }
  buffer += decoder.decode();
  // Whatever is left has no line ending; an unterminated event is discarded (see above).
}
