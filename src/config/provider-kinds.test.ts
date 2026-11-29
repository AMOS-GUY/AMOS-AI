/** M1a phase 1: provider-family configuration (C2) and legacy-config behaviour. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../tests/helpers.ts";
import { AmosError } from "../core/errors.ts";
import { loadConfig, validateConfig } from "./load.ts";
import { providerPolicies } from "./providers.ts";

const cloud = (kind: string, over: Record<string, unknown> = {}) => ({
  kind,
  baseUrl: "https://api.example.com/v1",
  location: "cloud",
  privacy: { allowPersonalData: false },
  ...over,
});
const localOllama = {
  kind: "ollama",
  baseUrl: "http://127.0.0.1:11434",
  location: "local",
  privacy: { allowPersonalData: true },
};

function configError(raw: unknown, ...fragments: string[]): string {
  try {
    validateConfig(raw, "test");
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    expect((error as AmosError).code).toBe("CONFIG_INVALID");
    const message = (error as AmosError).message;
    for (const f of fragments) expect(message).toContain(f);
    return message;
  }
  throw new Error("expected CONFIG_INVALID");
}

describe("provider families", () => {
  it("accepts ollama, deepseek and model-studio", () => {
    const c = validateConfig(
      {
        providers: {
          local: localOllama,
          ds: cloud("deepseek", { baseUrl: "https://api.deepseek.com" }),
          qwen: cloud("model-studio", {
            baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          }),
        },
      },
      "t",
    );
    expect(Object.fromEntries(Object.entries(c.providers).map(([id, p]) => [id, p.kind]))).toEqual({
      local: "ollama",
      ds: "deepseek",
      qwen: "model-studio",
    });
  });

  it("rejects unknown kinds with the list of valid ones", () => {
    configError(
      { providers: { x: cloud("openai") } },
      "providers.x.kind",
      "ollama, deepseek, model-studio",
    );
    configError({ providers: { x: cloud("DeepSeek") } }, "providers.x.kind");
    configError({ providers: { x: cloud("") } }, "providers.x.kind");
    const { kind: _omit, ...noKind } = cloud("deepseek");
    configError({ providers: { x: noKind } }, "providers.x.kind");
  });

  it("keeps cloud-only families cloud, even with a loopback URL (a local proxy is not local)", () => {
    for (const kind of ["deepseek", "model-studio"]) {
      configError(
        {
          providers: {
            x: {
              kind,
              baseUrl: "http://127.0.0.1:8080/v1",
              location: "local",
              privacy: { allowPersonalData: true },
            },
          },
        },
        "providers.x.location",
        "cloud service",
      );
    }
  });

  it("allows Ollama local only on loopback, and as cloud only over https", () => {
    expect(validateConfig({ providers: { o: localOllama } }, "t").providers["o"]?.location).toBe(
      "local",
    );
    configError(
      { providers: { o: { ...localOllama, baseUrl: "http://192.168.1.5:11434" } } },
      "providers.o",
    );
    const remote = validateConfig(
      {
        providers: {
          o: { ...localOllama, baseUrl: "https://ollama.example.net", location: "cloud" },
        },
      },
      "t",
    );
    expect(remote.providers["o"]?.location).toBe("cloud");
  });

  it("feeds the egress gate exactly the configured policy, regardless of kind", () => {
    const c = validateConfig({ providers: { o: localOllama, ds: cloud("deepseek") } }, "t");
    expect(providerPolicies(c).map((p) => [p.providerId, p.location, p.allowPersonalData])).toEqual(
      [
        ["o", "local", true],
        ["ds", "cloud", false],
      ],
    );
  });
});

describe("legacy kind: openai-compatible", () => {
  it("is refused with an actionable message naming the provider and the new kinds", () => {
    configError(
      { providers: { mine: cloud("openai-compatible") } },
      'providers.mine.kind: "openai-compatible" was replaced',
      '"ollama", "deepseek" or "model-studio"',
      "has not changed your file",
    );
  });

  it("lists every legacy provider at once", () => {
    const message = configError({
      providers: {
        a: cloud("openai-compatible"),
        b: { ...localOllama, kind: "openai-compatible" },
      },
    });
    expect(message).toContain("providers.a.kind");
    expect(message).toContain("providers.b.kind");
  });

  it("never rewrites the config file or touches secrets.env", () => {
    const dir = tempDir();
    const configFile = path.join(dir, "config.yaml");
    const secretsFile = path.join(dir, "secrets.env");
    const original =
      "providers:\n  ds:\n    kind: openai-compatible\n    baseUrl: https://api.deepseek.com\n    apiKeyEnv: DEEPSEEK_API_KEY\n    location: cloud\n    privacy:\n      allowPersonalData: false\n";
    fs.writeFileSync(configFile, original);
    fs.writeFileSync(secretsFile, "DEEPSEEK_API_KEY=placeholder-not-a-real-key\n", { mode: 0o600 });
    const before = fs.readFileSync(secretsFile, "utf8");
    let message = "";
    try {
      loadConfig({ configFile, env: {} });
    } catch (error) {
      message = (error as AmosError).message;
    }
    expect(message).toContain("was replaced");
    expect(message).not.toContain("placeholder-not-a-real-key");
    expect(fs.readFileSync(configFile, "utf8")).toBe(original);
    expect(fs.readFileSync(secretsFile, "utf8")).toBe(before);
  });
});
