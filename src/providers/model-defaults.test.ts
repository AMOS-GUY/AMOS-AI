/** M1a phase 1: the shipped model defaults, model resolution and capability filtering. */
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressGate } from "../core/egress-gate.ts";
import { AmosError } from "../core/errors.ts";
import { modelCapabilitiesSchema, PROVIDER_KINDS } from "../core/provider.ts";
import {
  loadModelDefaults,
  MODEL_DEFAULTS_FILE,
  type ModelDescriptor,
  parseModelDefaults,
  resolveModel,
  selectModels,
} from "./model-defaults.ts";

afterEach(() => vi.restoreAllMocks());

const entry = (over: Record<string, unknown> = {}) => ({
  provider: "deepseek",
  model: "m",
  status: "provisional",
  source: "test",
  capabilities: { contextWindow: 8000, maxOutputTokens: 1500 },
  ...over,
});
const yamlOf = (models: unknown[]) => JSON.stringify({ version: 1, models }); // JSON is valid YAML

describe("shipped model defaults (config/model-defaults.yaml)", () => {
  it("parses and validates against the capability schema, without network access", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const defaults = loadModelDefaults();
    expect(defaults.entries.length).toBeGreaterThan(0);
    for (const e of defaults.entries) {
      expect(modelCapabilitiesSchema.safeParse(e.capabilities).success).toBe(true);
      expect(PROVIDER_KINDS).toContain(e.provider);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("contains no prices (checked on the raw file text too)", () => {
    const text = fs.readFileSync(MODEL_DEFAULTS_FILE, "utf8");
    const keys = text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    expect(keys).not.toMatch(/\b(price|cost|usd|currency|billing)\s*:/i);
    expect(keys).not.toMatch(/\$\s*\d/);
  });

  it("is conservative: every entry provisional, nothing claimed beyond the minimum", () => {
    for (const e of loadModelDefaults().entries) {
      expect(e.status).toBe("provisional");
      expect(e.capabilities).toMatchObject({
        streaming: "none",
        toolCalling: "none",
        parallelToolCalls: false,
        structuredOutput: "none",
        vision: false,
        reasoningOutput: false,
      });
      expect(e.capabilities.maxOutputTokens).toBeLessThanOrEqual(1500);
      expect(e.capabilities.contextWindow).toBeLessThanOrEqual(8000);
    }
  });

  it("covers each M1 provider family at most once per model", () => {
    const keys = loadModelDefaults().entries.map((e) => `${e.provider}/${e.model}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("parseModelDefaults rejects malformed data", () => {
  const rejects = (text: string, fragment: RegExp) => {
    try {
      parseModelDefaults(text, "test.yaml");
    } catch (error) {
      expect(error).toBeInstanceOf(AmosError);
      expect((error as AmosError).message).toMatch(fragment);
      return;
    }
    throw new Error("expected rejection");
  };

  it("rejects unknown provider kinds, unknown fields and bad capabilities", () => {
    rejects(yamlOf([entry({ provider: "openai-compatible" })]), /provider/);
    rejects(yamlOf([entry({ provider: "openai" })]), /provider/);
    rejects(yamlOf([entry({ extra: true })]), /extra|Unrecognized/i);
    rejects(
      yamlOf([entry({ capabilities: { contextWindow: 100, maxOutputTokens: 200 } })]),
      /maxOutputTokens/,
    );
    rejects(
      yamlOf([
        entry({ capabilities: { contextWindow: 8000, maxOutputTokens: 1500, toolCalls: "yes" } }),
      ]),
      /toolCalls|Unrecognized/i,
    );
  });

  it("rejects any price-like field, anywhere", () => {
    rejects(yamlOf([entry({ price: 0.001 })]), /price fields/);
    rejects(
      yamlOf([
        entry({ capabilities: { contextWindow: 8000, maxOutputTokens: 1500, inputCostUsd: 1 } }),
      ]),
      /price fields/,
    );
  });

  it("rejects duplicates, bad status rules, wrong versions and invalid YAML", () => {
    rejects(yamlOf([entry(), entry()]), /duplicate entry for deepseek\/m/);
    rejects(yamlOf([entry({ status: "verified" })]), /verifiedOn/);
    rejects(yamlOf([entry({ verifiedOn: "2026-11-30" })]), /verifiedOn/);
    rejects(yamlOf([entry({ status: "guessed" })]), /status/);
    rejects(JSON.stringify({ version: 2, models: [] }), /version/);
    rejects("version: 1\nmodels: [\n", /not valid YAML/);
  });

  it("accepts a verified entry with a date", () => {
    const d = parseModelDefaults(
      yamlOf([entry({ status: "verified", verifiedOn: "2026-11-30" })]),
      "t",
    );
    expect(d.entries[0]?.status).toBe("verified");
  });
});

describe("resolveModel and selectModels", () => {
  const defaults = loadModelDefaults();
  const first = defaults.entries[0];
  if (!first) throw new Error("shipped defaults are empty");

  it("uses the shipped default for the provider's family", () => {
    const d = resolveModel(
      defaults,
      { id: "my-ds", kind: first.provider, models: {} },
      first.model,
    );
    expect(d).toMatchObject({
      providerId: "my-ds",
      model: first.model,
      source: "defaults-provisional",
    });
  });

  it("lets the owner's config replace a default entirely", () => {
    const override = modelCapabilitiesSchema.parse({
      contextWindow: 16000,
      maxOutputTokens: 1000,
      toolCalling: "native",
    });
    const d = resolveModel(
      defaults,
      { id: "p", kind: first.provider, models: { [first.model]: override } },
      first.model,
    );
    expect(d?.source).toBe("config");
    expect(d?.capabilities).toEqual(override);
  });

  it("does not look across families, and unknown models are not selectable", () => {
    const otherKind = PROVIDER_KINDS.find((k) => k !== first.provider) ?? "ollama";
    expect(
      resolveModel(defaults, { id: "p", kind: otherKind, models: {} }, first.model),
    ).toBeUndefined();
    expect(
      resolveModel(defaults, { id: "p", kind: first.provider, models: {} }, "no-such-model"),
    ).toBeUndefined();
  });

  it("filters the shipped data by requirements; conservative defaults never qualify for tools", () => {
    const candidates = defaults.entries.map(
      (e) =>
        resolveModel(
          defaults,
          { id: e.provider, kind: e.provider, models: {} },
          e.model,
        ) as ModelDescriptor,
    );
    expect(selectModels(candidates, {})).toHaveLength(candidates.length);
    expect(selectModels(candidates, { toolCalling: true })).toEqual([]);
    expect(selectModels(candidates, { structuredOutput: true })).toEqual([]);
    const big = selectModels(candidates, { minContextWindow: 8000 }).map((c) => c.kind);
    expect(big).not.toContain("ollama"); // the Ollama default assumes only 2048
    expect(selectModels(candidates, { minContextWindow: 100_000 })).toEqual([]);
  });

  it("preserves candidate order", () => {
    const caps = modelCapabilitiesSchema.parse({ contextWindow: 8000, maxOutputTokens: 1500 });
    const list: ModelDescriptor[] = ["a", "b", "c"].map((model) => ({
      providerId: "p",
      kind: "ollama",
      model,
      capabilities: caps,
      source: "config",
    }));
    expect(selectModels(list, {}).map((d) => d.model)).toEqual(["a", "b", "c"]);
  });
});

describe("capabilities are selection metadata, not authorisation", () => {
  it("maximal capabilities do not let local_only data reach a cloud provider", () => {
    const maximal = modelCapabilitiesSchema.parse({
      contextWindow: 1_000_000,
      maxOutputTokens: 100_000,
      streaming: "full",
      toolCalling: "native",
      parallelToolCalls: true,
      structuredOutput: "json_schema",
    });
    const [chosen] = selectModels(
      [
        {
          providerId: "cloud",
          kind: "deepseek",
          model: "x",
          capabilities: maximal,
          source: "config",
        },
      ],
      { toolCalling: true, structuredOutput: true },
    );
    expect(chosen?.providerId).toBe("cloud");
    // The gate decides from provider policy alone; capabilities are not even an input to it.
    const gate = new EgressGate([
      {
        providerId: "cloud",
        location: "cloud",
        enabled: true,
        allowPersonalData: true,
        origin: "https://x.example",
      },
    ]);
    expect(() =>
      gate.authorizeForProvider("cloud", [{ label: "local_only", content: "private" }], (c) => c),
    ).toThrow(/never leaves this machine/);
    expect(() =>
      gate.authorizeForProvider("unselected", [{ label: "public", content: "x" }], (c) => c),
    ).toThrow(/Unknown provider/);
  });
});
