import { AmosError } from "../core/errors.ts";
import { MAX_INPUT_TOKENS_PER_REQUEST } from "../core/limits.ts";

/**
 * Provisional, script-aware token estimator (ADR-035, ADR-038 P5). No tokenizer dependency.
 *
 * **This is not a tokenizer and makes no accuracy claim.** It was designed to over-count, using
 * one hard fact and several deliberately pessimistic rules:
 *
 *  - Hard bound: byte-level BPE tokenizers (GPT-style; publicly described for the DeepSeek and Qwen
 *    families) never produce more tokens than the text has UTF-8 bytes. Non-ASCII text outside the
 *    CJK ranges (emoji, Cyrillic, Arabic, Devanagari, Thai, accented Latin…) is therefore counted
 *    at its **UTF-8 byte length**, which cannot under-count it for such tokenizers.
 *  - CJK ideographs, kana and Hangul: 1 token per character. Common characters are usually single
 *    tokens; rare ones can take 2-3 in byte-level BPE, so very rare-character text could be
 *    under-counted. This is a known, documented limitation.
 *  - ASCII letters and digits are measured as alphanumeric runs. Every digit is 1 token (several
 *    tokenizers split numbers into single digits). Letters count ceil(n / 3) in a run of up to 12
 *    characters (an ordinary word) and ceil(n / 2) in a longer run (identifiers, hex, base64).
 *  - Punctuation and symbols: 1 token each. Newlines: 1 each. One space before a word is free
 *    (BPE merges it into the word); other whitespace counts ceil(n / 4), at least 1.
 *  - Each message adds MESSAGE_OVERHEAD for role and template tokens; each request adds
 *    REQUEST_OVERHEAD.
 *
 * Every estimate that decides whether something fits gets the 20% margin on top (ADR-035):
 * `conservative = ceil(estimate × 1.2)`. Provider-reported usage, when available, is the reference
 * for settlement. Calibrate against reported counts (Ollama now, cloud in phase 6) before relaxing
 * any rule here.
 */

export const ESTIMATOR_VERSION = 1;
export const MESSAGE_OVERHEAD = 8;
export const REQUEST_OVERHEAD = 16;
const LONG_RUN = 12;

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, punctuation, kana, Bopomofo, Han
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo extended-A
    (cp >= 0xac00 && cp <= 0xd7ff) || // Hangul syllables and Jamo extended-B
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xff00 && cp <= 0xffef) || // half- and full-width forms
    (cp >= 0x20000 && cp <= 0x3134f) // CJK extensions B-H
  );
}

function utf8Length(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

const isLetter = (cp: number) => (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
const isDigit = (cp: number) => cp >= 0x30 && cp <= 0x39;
const isHorizontalSpace = (cp: number) => cp === 0x20 || cp === 0x09 || cp === 0x0d;

/** Estimated tokens for one piece of text (no message overhead, no margin). */
export function estimateTextTokens(text: string): number {
  if (typeof text !== "string") throw new AmosError("INTERNAL", "Token estimates need text.");
  let tokens = 0;
  let letters = 0; // current alphanumeric run: letters
  let digits = 0; //                          and digits
  let spaces = 0;
  const flushRun = () => {
    const length = letters + digits;
    if (length > 0) tokens += digits + Math.ceil(letters / (length > LONG_RUN ? 2 : 3));
    letters = 0;
    digits = 0;
  };
  // A single space before a word is merged into it by BPE; anything else costs at least 1.
  const flushSpaces = (beforeText: boolean) => {
    if (spaces > 1 || (spaces === 1 && !beforeText)) tokens += Math.ceil(spaces / 4);
    spaces = 0;
  };
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (isLetter(cp) || isDigit(cp)) {
      flushSpaces(true);
      if (isLetter(cp)) letters++;
      else digits++;
      continue;
    }
    flushRun();
    if (isHorizontalSpace(cp)) {
      spaces++;
      continue;
    }
    flushSpaces(true);
    if (cp < 0x80)
      tokens += 1; // newline, punctuation, symbol, control
    else if (isCjk(cp)) tokens += 1;
    else tokens += utf8Length(cp);
  }
  flushRun();
  flushSpaces(false);
  return tokens;
}

/** Estimated tokens for the exact messages of one request, including template overhead. */
export function estimateMessagesTokens(messages: readonly { readonly content: string }[]): number {
  let total = REQUEST_OVERHEAD;
  for (const m of messages) total += MESSAGE_OVERHEAD + estimateTextTokens(m.content);
  return total;
}

/** ceil(estimate × 1.2) in integer arithmetic (ADR-035). Never smaller than the estimate. */
export function withSafetyMargin(estimate: number): number {
  if (!Number.isSafeInteger(estimate) || estimate < 0 || estimate > 1e12) {
    throw new AmosError("INTERNAL", "A token estimate must be a non-negative safe integer.");
  }
  return Math.floor((estimate * 6 + 4) / 5);
}

export interface InputEstimate {
  readonly estimated: number;
  readonly conservative: number;
  readonly limit: number;
  readonly fits: boolean;
}

/**
 * Input check for one request (ADR-034): the conservative estimate of everything that will be sent
 * (system prompt, history, new message, tool results) must be ≤ 8,000. The caller refuses the
 * request when `fits` is false; nothing is ever trimmed.
 */
export function estimateRequestInput(
  messages: readonly { readonly content: string }[],
): InputEstimate {
  const estimated = estimateMessagesTokens(messages);
  const conservative = withSafetyMargin(estimated);
  return {
    estimated,
    conservative,
    limit: MAX_INPUT_TOKENS_PER_REQUEST,
    fits: conservative <= MAX_INPUT_TOKENS_PER_REQUEST,
  };
}
