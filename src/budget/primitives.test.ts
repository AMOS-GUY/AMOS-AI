/**
 * M1a phase 4a: money, UTC periods, prices and the provisional token estimator (ADR-038).
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AmosError } from "../core/errors.ts";
import { MAX_OUTPUT_TOKENS_PER_REQUEST } from "../core/limits.ts";
import { ceilDiv, formatUsd, parseUsd, toSafeMicroUsd } from "./money.ts";
import { isCalendarDate, utcPeriod } from "./periods.ts";
import {
  costMicroUsd,
  MAX_PRICE_MICRO_USD_PER_MTOK,
  MAX_REPORTED_TOKENS,
  type Price,
  priceOn,
  reservationMicroUsd,
} from "./pricing.ts";
import {
  estimateMessagesTokens,
  estimateRequestInput,
  estimateTextTokens,
  MESSAGE_OVERHEAD,
  REQUEST_OVERHEAD,
  withSafetyMargin,
} from "./tokens.ts";

/** The illustrative prices of the design review: $0.50 in / $2.00 out per million tokens. */
const PRICE = { inputMicroUsdPerMTok: 500_000, outputMicroUsdPerMTok: 2_000_000 };

describe("money: decimal strings to integer micro-USD", () => {
  it("parses exact amounts", () => {
    expect(parseUsd("0.05")).toBe(50_000);
    expect(parseUsd("0.10")).toBe(100_000);
    expect(parseUsd("2.00")).toBe(2_000_000);
    expect(parseUsd("0.000001")).toBe(1);
    expect(parseUsd("0.123456")).toBe(123_456);
    expect(parseUsd("1000")).toBe(1_000_000_000);
    expect(parseUsd("0")).toBe(0);
  });

  it("is exact where a float parser under-prices", () => {
    // The trap this design avoids: floor(Number("0.001001") * 1e6) is 1000.
    expect(Math.floor(Number("0.001001") * 1e6)).toBe(1000);
    expect(parseUsd("0.001001")).toBe(1001);
    expect(parseUsd("0.000511")).toBe(511);
  });

  it.each([
    "0.1234567",
    "1e-3",
    ".5",
    "5.",
    "-0.5",
    " 0.5",
    "0.5 ",
    "0x10",
    "",
    "0,5",
    "1_000",
    "01.5",
    "Infinity",
    "NaN",
  ])("refuses %j", (bad) => {
    expect(() => parseUsd(bad)).toThrow(AmosError);
  });

  it("refuses non-strings, including YAML/JSON numbers", () => {
    expect(() => parseUsd(0.05)).toThrow(/quoted decimal/);
    expect(() => parseUsd(undefined)).toThrow(AmosError);
  });

  it("rounds division up, exactly, and refuses negative input", () => {
    expect(ceilDiv(0n, 7n)).toBe(0n);
    expect(ceilDiv(1n, 1_000_000n)).toBe(1n);
    expect(ceilDiv(1_000_000n, 1_000_000n)).toBe(1n);
    expect(ceilDiv(1_000_001n, 1_000_000n)).toBe(2n);
    expect(() => ceilDiv(-1n, 2n)).toThrow();
    expect(() => ceilDiv(1n, 0n)).toThrow();
  });

  it("ceilDiv is the tight ceiling on 20,000 seeded random cases", () => {
    let seed = 20261204;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 20_000; i++) {
      const n = BigInt(rnd()) * BigInt(rnd());
      const d = BigInt((rnd() % 5_000_000) + 1);
      const q = ceilDiv(n, d);
      expect(q * d >= n).toBe(true);
      if (n > 0n) expect((q - 1n) * d < n).toBe(true);
    }
  });

  it("refuses amounts outside the safe-integer range instead of approximating", () => {
    expect(toSafeMicroUsd(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => toSafeMicroUsd(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(AmosError);
  });

  it("formats exactly", () => {
    expect(formatUsd(6_000)).toBe("$0.006000");
    expect(formatUsd(-2_200)).toBe("-$0.002200");
    expect(formatUsd(2_000_000)).toBe("$2.000000");
  });
});

describe("UTC periods (ADR-033)", () => {
  it("splits days and months at 00:00:00.000Z", () => {
    expect(utcPeriod(new Date("2026-12-04T23:59:59.999Z"))).toEqual({
      at: "2026-12-04T23:59:59.999Z",
      day: "2026-12-04",
      month: "2026-12",
    });
    expect(utcPeriod(new Date("2026-12-05T00:00:00.000Z")).day).toBe("2026-12-05");
    expect(utcPeriod(new Date("2026-11-30T23:59:59.999Z")).month).toBe("2026-11");
    expect(utcPeriod(new Date("2026-12-01T00:00:00.000Z")).month).toBe("2026-12");
    expect(utcPeriod(new Date("2026-12-31T23:59:59.999Z")).month).toBe("2026-12");
    expect(utcPeriod(new Date("2027-01-01T00:00:00.000Z")).month).toBe("2027-01");
  });

  it("refuses an invalid clock value", () => {
    expect(() => utcPeriod(new Date(Number.NaN))).toThrow(AmosError);
    expect(() => utcPeriod(new Date("+010000-01-01T00:00:00.000Z"))).toThrow(AmosError);
  });

  it("validates calendar dates", () => {
    expect(isCalendarDate("2026-12-01")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-30")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-1-01")).toBe(false);
  });

  it("is identical whatever the process time zone (TZ)", () => {
    const script =
      'import { utcPeriod } from "./src/budget/periods.ts";' +
      'process.stdout.write(JSON.stringify(["2026-12-04T23:30:00.000Z","2026-12-31T16:30:00.000Z","2026-12-01T07:59:59.999Z"].map((t) => utcPeriod(new Date(t)))));';
    const outputs = ["UTC", "Asia/Shanghai", "America/Los_Angeles", "Pacific/Kiritimati"].map(
      (tz) => {
        const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, TZ: tz },
          encoding: "utf8",
        });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout;
      },
    );
    expect(new Set(outputs).size).toBe(1);
    expect(JSON.parse(outputs[0] as string)[1]).toMatchObject({
      day: "2026-12-31",
      month: "2026-12",
    });
  });
});

describe("prices and costs (ADR-029, ADR-035)", () => {
  const entry = (effectiveFrom: string, input: number): Price => ({
    providerId: "deepseek",
    model: "deepseek-chat",
    inputMicroUsdPerMTok: input,
    outputMicroUsdPerMTok: 1,
    effectiveFrom,
  });
  const table = [entry("2026-11-01", 1), entry("2026-12-01", 2), entry("2026-12-15", 3)];

  it("uses the latest entry on or before the UTC date and ignores future ones", () => {
    expect(priceOn(table, "deepseek", "deepseek-chat", "2026-12-04")?.inputMicroUsdPerMTok).toBe(2);
    expect(priceOn(table, "deepseek", "deepseek-chat", "2026-12-01")?.inputMicroUsdPerMTok).toBe(2);
    expect(priceOn(table, "deepseek", "deepseek-chat", "2026-11-30")?.inputMicroUsdPerMTok).toBe(1);
    expect(priceOn(table, "deepseek", "deepseek-chat", "2026-12-15")?.inputMicroUsdPerMTok).toBe(3);
  });

  it("returns undefined (no request) when nothing applies", () => {
    expect(priceOn(table, "deepseek", "deepseek-chat", "2026-10-31")).toBeUndefined();
    expect(priceOn(table, "deepseek", "deepseek-reasoner", "2026-12-04")).toBeUndefined();
    expect(priceOn(table, "model-studio", "deepseek-chat", "2026-12-04")).toBeUndefined();
    expect(priceOn([entry("2026-12-15", 3)], "deepseek", "deepseek-chat", "2026-12-04")).toBe(
      undefined,
    );
  });

  it("reproduces every worked example of the design review", () => {
    // raw 5,000 → conservative 6,000; 6,000 × 0.5 + 1,500 × 2.0 = 6,000 µUSD
    expect(withSafetyMargin(5_000)).toBe(6_000);
    expect(reservationMicroUsd(6_000, PRICE)).toBe(6_000);
    expect(costMicroUsd(4_800, 700, PRICE)).toBe(3_800);
    expect(costMicroUsd(7_600, 1_500, PRICE)).toBe(6_800);
    expect(Math.floor(50_000 / 6_000)).toBe(8);
    expect(Math.floor(100_000 / 6_000)).toBe(16);
  });

  it("handles very small requests, six-decimal prices and the maximum price", () => {
    expect(reservationMicroUsd(2, { inputMicroUsdPerMTok: 1, outputMicroUsdPerMTok: 1 })).toBe(1);
    expect(costMicroUsd(1, 1, { inputMicroUsdPerMTok: 1, outputMicroUsdPerMTok: 1 })).toBe(1);
    expect(costMicroUsd(0, 0, PRICE)).toBe(0);
    const sixDecimals = {
      inputMicroUsdPerMTok: parseUsd("0.270001"),
      outputMicroUsdPerMTok: parseUsd("1.100009"),
    };
    expect(reservationMicroUsd(8_000, sixDecimals)).toBe(3_811);
    const max = {
      inputMicroUsdPerMTok: MAX_PRICE_MICRO_USD_PER_MTOK,
      outputMicroUsdPerMTok: MAX_PRICE_MICRO_USD_PER_MTOK,
    };
    expect(reservationMicroUsd(8_000, max)).toBe(9_500_000); // $9.50: never fits a budget
    expect(costMicroUsd(MAX_REPORTED_TOKENS, MAX_REPORTED_TOKENS, max)).toBe(2_000_000_000_000);
  });

  it("reserves at least 1 µUSD and always the full 1,500 output tokens (P4)", () => {
    expect(reservationMicroUsd(100, { inputMicroUsdPerMTok: 0, outputMicroUsdPerMTok: 0 })).toBe(1);
    expect(
      reservationMicroUsd(0, { inputMicroUsdPerMTok: 0, outputMicroUsdPerMTok: 1_000_000 }),
    ).toBe(MAX_OUTPUT_TOKENS_PER_REQUEST);
  });

  it("never undercharges: one ceiling over the combined numerator (20,000 seeded cases)", () => {
    let seed = 7;
    const rnd = (m: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % m;
    };
    for (let i = 0; i < 20_000; i++) {
      const p = { inputMicroUsdPerMTok: rnd(5_000_000), outputMicroUsdPerMTok: rnd(20_000_000) };
      const a = rnd(10_000);
      const b = rnd(1_501);
      const exact =
        BigInt(a) * BigInt(p.inputMicroUsdPerMTok) + BigInt(b) * BigInt(p.outputMicroUsdPerMTok);
      const charged = BigInt(costMicroUsd(a, b, p));
      expect(charged * 1_000_000n >= exact).toBe(true);
      // and settlement within the margin never exceeds the reservation
      const est = rnd(6_667);
      const reported = Math.floor((est * 6) / 5);
      expect(costMicroUsd(reported, b, p)).toBeLessThanOrEqual(
        reservationMicroUsd(withSafetyMargin(est), p),
      );
    }
  });

  it("refuses token counts it cannot compute", () => {
    expect(() => costMicroUsd(-1, 0, PRICE)).toThrow(AmosError);
    expect(() => costMicroUsd(1.5, 0, PRICE)).toThrow(AmosError);
    expect(() => costMicroUsd(MAX_REPORTED_TOKENS + 1, 0, PRICE)).toThrow(AmosError);
    expect(() => costMicroUsd(1e300, 0, PRICE)).toThrow(AmosError);
  });
});

describe("token estimator (provisional, ADR-035/038)", () => {
  it("applies the 20% margin as an exact integer ceiling", () => {
    const cases: [number, number][] = [
      [0, 0],
      [1, 2],
      [4, 5],
      [5, 6],
      [6, 8],
      [5_000, 6_000],
      [6_666, 8_000],
      [6_667, 8_001],
    ];
    for (const [e, c] of cases) expect(withSafetyMargin(e)).toBe(c);
    for (let e = 0; e < 100_000; e++) {
      const c = withSafetyMargin(e);
      expect(c * 5 >= e * 6 && (c - 1) * 5 < e * 6).toBe(true);
    }
  });

  it("counts non-CJK non-ASCII text at its UTF-8 byte length (a hard bound for byte-level BPE)", () => {
    for (const text of ["👍🎉🚀", "Привет мир", "बजट अनुरोध", "งบประมาณ", "naïve café"]) {
      const nonAsciiBytes = [...text]
        .filter((c) => (c.codePointAt(0) as number) >= 0x80)
        .reduce((n, c) => n + Buffer.byteLength(c, "utf8"), 0);
      expect(estimateTextTokens(text)).toBeGreaterThanOrEqual(nonAsciiBytes);
    }
    expect(estimateTextTokens("👍")).toBe(4);
  });

  it("counts CJK one per character, digits one each, long letter runs at half", () => {
    expect(estimateTextTokens("预算在发送请求之前预留")).toBe(11);
    expect(estimateTextTokens("予算はリクエスト")).toBe(8);
    expect(estimateTextTokens("예산은 요청을")).toBe(6);
    expect(estimateTextTokens("1234567890")).toBe(10);
    expect(estimateTextTokens("abc")).toBe(1);
    expect(estimateTextTokens("abcdefghijklmnop")).toBe(8); // 16 letters, a non-word run
    expect(estimateTextTokens("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=")).toBeGreaterThanOrEqual(18);
  });

  it("is never zero for non-empty text and never decreases when text is appended", () => {
    const samples = ["a", " ", "\n", "{", "我", "é", "the quick brown fox", '{"id": 42}', "   x"];
    for (const s of samples) expect(estimateTextTokens(s)).toBeGreaterThan(0);
    let seed = 99;
    const alphabet = 'ab cZ9\n{}":,.-_/我がé👍\t';
    for (let i = 0; i < 2_000; i++) {
      let text = "";
      for (let j = 0; j < 40; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        text += [...alphabet][seed % [...alphabet].length];
      }
      const cut = seed % text.length;
      expect(estimateTextTokens(text)).toBeGreaterThanOrEqual(
        estimateTextTokens(text.slice(0, cut)),
      );
    }
  });

  it("adds per-message and per-request overhead", () => {
    expect(estimateMessagesTokens([{ content: "" }])).toBe(REQUEST_OVERHEAD + MESSAGE_OVERHEAD);
    expect(estimateMessagesTokens([{ content: "abc" }, { content: "1" }])).toBe(
      REQUEST_OVERHEAD + 2 * MESSAGE_OVERHEAD + 2,
    );
  });

  it("enforces the 8,000-token input cap on the conservative estimate (ADR-034)", () => {
    const at = (digits: number) => estimateRequestInput([{ content: "1".repeat(digits) }]);
    // estimate = 16 + 8 + digits; conservative ≤ 8,000 ⇔ estimate ≤ 6,666
    expect(at(6_642)).toMatchObject({ estimated: 6_666, conservative: 8_000, fits: true });
    expect(at(6_643)).toMatchObject({ estimated: 6_667, conservative: 8_001, fits: false });
  });
});
