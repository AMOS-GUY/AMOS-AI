import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { z } from "zod";
import { formatIssues } from "../config/load.ts";
import { AmosError } from "../core/errors.ts";
import {
  type ModelCapabilities,
  type ModelRequirements,
  meetsRequirements,
  modelCapabilitiesSchema,
  PROVIDER_KINDS,
  type ProviderKind,
} from "../core/provider.ts";

/**
 * The shipped model defaults (ADR-025): a version-controlled YAML file, read from disk, never
 * fetched. The path resolves to `config/model-defaults.yaml` at the repository root from both
 * `src/providers/` and the built `dist/providers/` (same depth), so no build step copies it.
 *
 * Selection helpers here only *filter* candidates. Whether data may go to a provider is decided by
 * the egress gate from config (ADR-028); nothing in this module grants permission.
 */

export const MODEL_DEFAULTS_FILE = fileURLToPath(
  new URL("../../config/model-defaults.yaml", import.meta.url),
);

const entrySchema = z
  .object({
    provider: z.enum(PROVIDER_KINDS),
    model: z.string().trim().min(1),
    status: z.enum(["provisional", "verified"]),
    /** Required when status is verified: the date the capabilities were checked. */
    verifiedOn: z.iso.date().optional(),
    /** Where the entry comes from, in a sentence. */
    source: z.string().trim().min(1),
    capabilities: modelCapabilitiesSchema,
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.status === "verified" && entry.verifiedOn === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedOn"],
        message: "is required for verified entries",
      });
    }
    if (entry.status === "provisional" && entry.verifiedOn !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedOn"],
        message: "only belongs on verified entries",
      });
    }
  });

const fileSchema = z
  .object({ version: z.literal(1), models: z.array(entrySchema) })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.models.forEach((m, i) => {
      const key = `${m.provider}/${m.model}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["models", i, "model"],
          message: `duplicate entry for ${key}`,
        });
      }
      seen.add(key);
    });
  });

export type ModelDefaultsEntry = z.infer<typeof entrySchema>;
export interface ModelDefaults {
  readonly entries: readonly ModelDefaultsEntry[];
}

// Belt and braces on top of the strict schema: pricing must never appear in this file (ADR-025).
const PRICE_LIKE_KEY = /price|cost|usd|currency|tariff|billing/i;

function priceLikeKeys(value: unknown, path: string[] = []): string[] {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(PRICE_LIKE_KEY.test(key) ? [[...path, key].join(".")] : []),
    ...priceLikeKeys(child, [...path, key]),
  ]);
}

/** Parse and validate model defaults text. Errors name the file and every problem. */
export function parseModelDefaults(text: string, source: string): ModelDefaults {
  const doc = parseDocument(text, { uniqueKeys: true });
  const yamlError = doc.errors[0];
  if (yamlError) {
    throw new AmosError("CONFIG_PARSE", `${source} is not valid YAML: ${yamlError.code}.`);
  }
  const raw: unknown = doc.toJS();
  const prices = priceLikeKeys(raw);
  if (prices.length > 0) {
    throw new AmosError(
      "CONFIG_INVALID",
      `${source} contains price fields (${prices.join(", ")}). Prices are your configuration, not model defaults.`,
      { hint: "Remove them; cloud prices go in config.yaml in USD with a date (ADR-029)." },
    );
  }
  const result = fileSchema.safeParse(raw);
  if (!result.success) {
    throw new AmosError(
      "CONFIG_INVALID",
      `Invalid model defaults in ${source}:\n${formatIssues(result.error.issues)}`,
    );
  }
  return { entries: result.data.models };
}

export function loadModelDefaults(file: string = MODEL_DEFAULTS_FILE): ModelDefaults {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new AmosError("CONFIG_PARSE", `Cannot read model defaults ${file}.`, { cause: error });
  }
  return parseModelDefaults(text, file);
}

/** A model a provider could serve, with the capabilities AMOS will assume and where they came from. */
export interface ModelDescriptor {
  readonly providerId: string;
  readonly kind: ProviderKind;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  /** `config` overrides `defaults` completely; `provisional` defaults are unverified lower bounds. */
  readonly source: "config" | "defaults-provisional" | "defaults-verified";
}

/**
 * Capabilities for one model of one configured provider: the owner's config entry if present
 * (it replaces the default entirely — no merging), else the shipped default for that provider
 * family, else undefined (unknown model: not selectable).
 */
export function resolveModel(
  defaults: ModelDefaults,
  provider: {
    readonly id: string;
    readonly kind: ProviderKind;
    readonly models: Readonly<Record<string, ModelCapabilities>>;
  },
  model: string,
): ModelDescriptor | undefined {
  const configured = provider.models[model];
  if (configured) {
    return {
      providerId: provider.id,
      kind: provider.kind,
      model,
      capabilities: configured,
      source: "config",
    };
  }
  const entry = defaults.entries.find((e) => e.provider === provider.kind && e.model === model);
  if (!entry) return undefined;
  return {
    providerId: provider.id,
    kind: provider.kind,
    model,
    capabilities: entry.capabilities,
    source: entry.status === "verified" ? "defaults-verified" : "defaults-provisional",
  };
}

/**
 * Filter candidates by task requirements, preserving order. Selection only: the result says
 * which models *could* do the task, not that any data may be sent to them.
 */
export function selectModels(
  candidates: readonly ModelDescriptor[],
  requirements: ModelRequirements,
): ModelDescriptor[] {
  return candidates.filter((c) => meetsRequirements(c.capabilities, requirements));
}
