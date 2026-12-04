/**
 * M1a phase 4b: cloud opt-in, budget limits and pricing in config.yaml (ADR-029, ADR-038).
 */
import { describe, expect, it } from "vitest";
import { budgetPolicyFromConfig } from "../budget/guard.ts";
import { AmosError } from "../core/errors.ts";
import { parseYamlConfig, validateConfig } from "./load.ts";
import { defaultConfig } from "./schema.ts";

const deepseek = {
  kind: "deepseek",
  baseUrl: "https://api.deepseek.com",
  location: "cloud",
  privacy: { allowPersonalData: false },
};
const ollama = { kind: "ollama", location: "local", privacy: { allowPersonalData: true } };
const price = {
  provider: "deepseek",
  model: "deepseek-chat",
  inputUsdPerMillionTokens: "0.27",
  outputUsdPerMillionTokens: "1.10",
  effectiveFrom: "2026-12-01",
};

function invalid(raw: unknown, fragment: string | RegExp): void {
  try {
    validateConfig(raw, "t");
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    expect((error as AmosError).code).toBe("CONFIG_INVALID");
    expect((error as AmosError).message).toMatch(fragment);
    return;
  }
  throw new Error("expected the configuration to be refused");
}

describe("defaults", () => {
  it("has cloud off, the approved limits and no prices", () => {
    const config = defaultConfig();
    expect(config.cloud).toEqual({ enabled: false });
    expect(config.budget).toEqual({ perTaskUsd: "0.05", perDayUsd: "0.10", perMonthUsd: "2.00" });
    expect(config.pricing).toEqual([]);
    expect(budgetPolicyFromConfig(config)).toEqual({
      cloudEnabled: false,
      limits: { task: 50_000, day: 100_000, month: 2_000_000 },
      prices: [],
    });
  });
});

describe("budget limits", () => {
  it("accepts lower limits", () => {
    const config = validateConfig(
      { budget: { perTaskUsd: "0.01", perDayUsd: "0.02", perMonthUsd: "0.50" } },
      "t",
    );
    expect(budgetPolicyFromConfig(config).limits).toEqual({
      task: 10_000,
      day: 20_000,
      month: 500_000,
    });
  });

  it("refuses anything above the approved ceilings (P8)", () => {
    invalid({ budget: { perTaskUsd: "0.050001" } }, /approved ceiling of \$0\.05/);
    invalid({ budget: { perDayUsd: "0.11" } }, /approved ceiling of \$0\.10/);
    invalid({ budget: { perMonthUsd: "2.01" } }, /approved ceiling of \$2\.00/);
  });

  it("requires task ≤ day ≤ month (P18)", () => {
    invalid(
      { budget: { perTaskUsd: "0.05", perDayUsd: "0.04" } },
      /perTaskUsd: cannot exceed perDayUsd/,
    );
    invalid(
      { budget: { perDayUsd: "0.10", perMonthUsd: "0.09" } },
      /perDayUsd: cannot exceed perMonthUsd/,
    );
  });

  it("refuses YAML numbers and malformed amounts", () => {
    invalid(parseYamlConfig("budget:\n  perDayUsd: 0.10\n", "t"), /quoted decimal/);
    invalid({ budget: { perDayUsd: "1e-2" } }, /quoted decimal/);
    invalid({ budget: { perDayUsd: "0.1234567" } }, /at most 6 decimals/);
    invalid({ budget: { perDayUsd: "-0.01" } }, /quoted decimal/);
    invalid({ budget: { perWeekUsd: "0.10" } }, /perWeekUsd/);
  });

  it("cannot be changed by environment variables", () => {
    // Only logging, offline mode and the port have AMOS_* overrides (src/config/env.ts).
    const config = validateConfig({}, "t");
    expect(config.budget.perDayUsd).toBe("0.10");
  });
});

describe("pricing", () => {
  it("parses dated entries into micro-USD per million tokens", () => {
    const config = validateConfig(
      {
        providers: { deepseek },
        pricing: [
          price,
          { ...price, effectiveFrom: "2026-11-01", inputUsdPerMillionTokens: "0.14" },
        ],
      },
      "t",
    );
    expect(budgetPolicyFromConfig(config).prices).toEqual([
      {
        providerId: "deepseek",
        model: "deepseek-chat",
        inputMicroUsdPerMTok: 270_000,
        outputMicroUsdPerMTok: 1_100_000,
        effectiveFrom: "2026-12-01",
      },
      {
        providerId: "deepseek",
        model: "deepseek-chat",
        inputMicroUsdPerMTok: 140_000,
        outputMicroUsdPerMTok: 1_100_000,
        effectiveFrom: "2026-11-01",
      },
    ]);
  });

  it("keeps an unquoted YAML date a string and validates it as a real date", () => {
    const yaml = `providers:
  deepseek: { kind: deepseek, baseUrl: "https://api.deepseek.com", location: cloud, privacy: { allowPersonalData: false } }
pricing:
  - { provider: deepseek, model: deepseek-chat, inputUsdPerMillionTokens: "0.27", outputUsdPerMillionTokens: "1.10", effectiveFrom: 2026-12-01 }
`;
    expect(validateConfig(parseYamlConfig(yaml, "t"), "t").pricing[0]?.effectiveFrom).toBe(
      "2026-12-01",
    );
    invalid(
      { providers: { deepseek }, pricing: [{ ...price, effectiveFrom: "2026-02-30" }] },
      /real date/,
    );
  });

  it("refuses unquoted prices, too many decimals and prices above $1000 per million", () => {
    invalid(
      parseYamlConfig(
        `providers:\n  deepseek: { kind: deepseek, baseUrl: "https://api.deepseek.com", location: cloud, privacy: { allowPersonalData: false } }\npricing:\n  - { provider: deepseek, model: m, inputUsdPerMillionTokens: 0.27, outputUsdPerMillionTokens: "1", effectiveFrom: "2026-12-01" }\n`,
        "t",
      ),
      /quoted decimal/,
    );
    invalid(
      { providers: { deepseek }, pricing: [{ ...price, outputUsdPerMillionTokens: "1.1000001" }] },
      /6 decimals/,
    );
    invalid(
      { providers: { deepseek }, pricing: [{ ...price, inputUsdPerMillionTokens: "1000.000001" }] },
      /\$1000/,
    );
    expect(() =>
      validateConfig(
        { providers: { deepseek }, pricing: [{ ...price, inputUsdPerMillionTokens: "1000" }] },
        "t",
      ),
    ).not.toThrow();
  });

  it("refuses duplicates, unknown providers and prices for local providers", () => {
    invalid({ providers: { deepseek }, pricing: [price, price] }, /duplicates another entry/);
    invalid(
      { providers: { deepseek }, pricing: [{ ...price, provider: "other" }] },
      /names no configured provider/,
    );
    invalid(
      { providers: { ollama }, pricing: [{ ...price, provider: "ollama" }] },
      /local providers have no price/,
    );
    invalid({ providers: { deepseek }, pricing: [{ ...price, currency: "CNY" }] }, /currency/);
  });
});
