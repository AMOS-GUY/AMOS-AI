import { z } from "zod";
import { parseUsd, USD_DECIMAL_PATTERN } from "../budget/money.ts";
import { isCalendarDate } from "../budget/periods.ts";
import { MAX_PRICE_MICRO_USD_PER_MTOK } from "../budget/pricing.ts";
import { APPROVED_BUDGET_CEILINGS_MICRO_USD } from "../core/limits.ts";
import { isLoopbackHost } from "../core/loopback.ts";
import {
  CLOUD_ONLY_PROVIDER_KINDS,
  modelCapabilitiesSchema,
  PROVIDER_KINDS,
} from "../core/provider.ts";

/**
 * The owner-editable configuration (`config.yaml`) and its defaults.
 *
 * Every object is `.strict()` so a typo ("loging:") is an error instead of being silently ignored.
 * Secrets never appear here: providers name the environment variable that holds their key
 * (`apiKeyEnv`), and the loader rejects secret-looking keys outright.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export const logLevelSchema = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof logLevelSchema>;

const loggingSchema = z
  .object({
    level: logLevelSchema.default("info"),
    file: z
      .object({
        enabled: z.boolean().default(true),
        maxBytes: z
          .number()
          .int()
          .min(64 * 1024)
          .default(5 * 1024 * 1024),
        maxFiles: z.number().int().min(1).max(20).default(5),
      })
      .strict()
      .prefault({}),
  })
  .strict();

// amosd binds to loopback only. Remote access (M5) goes through an authenticated overlay network,
// never by widening this — so the schema refuses any other address.
const serverSchema = z
  .object({
    host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(47821),
  })
  .strict();

// Timeouts the HTTP transport (src/net/http.ts) actually enforces. There is deliberately no
// separate "connect" timeout: Node's built-in fetch cannot enforce one without the undici package
// (M0.1 F4). DNS, connect and TLS are covered by headersTimeoutMs.
const networkSchema = z
  .object({
    /** true = no requests except to this machine (loopback). */
    offline: z.boolean().default(false),
    /** From sending the request until response headers arrive (includes DNS, connect, TLS). */
    headersTimeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
    /** Longest silence allowed between two chunks of a response body. */
    idleTimeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
    /** Hard limit for the whole request, including reading the full body. */
    requestTimeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000),
  })
  .strict()
  .superRefine((n, ctx) => {
    for (const key of ["headersTimeoutMs", "idleTimeoutMs"] as const) {
      if (n[key] > n.requestTimeoutMs) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `cannot exceed requestTimeoutMs (${n.requestTimeoutMs})`,
        });
      }
    }
  });

// `secret` is allowed for directories (it only restricts further). `public` is allowed for an
// explicitly listed directory, never as the default for unclassified data.
const directoryLabelSchema = z.enum(["public", "personal", "local_only", "secret"]);

const defaultLabelSchema = z.enum(["personal", "local_only"], {
  error: () =>
    "must be local_only (the default) or personal. Unclassified data is never treated as public; list public directories explicitly under privacy.directories",
});

function normalizeDirKey(p: string): string {
  return p.trim().replace(/[\\/]+$/, "") || p.trim();
}

const privacySchema = z
  .object({
    /** Label for owner data that no rule classifies. Conservative default: local_only. */
    defaultLabel: defaultLabelSchema.default("local_only"),
    directories: z
      .array(
        z
          .object({
            path: z.string().trim().min(1),
            label: directoryLabelSchema,
          })
          .strict(),
      )
      .default([]),
  })
  .strict()
  .superRefine((privacy, ctx) => {
    // Two entries for one directory would make its label depend on order — a silent downgrade risk.
    const seen = new Map<string, number>();
    privacy.directories.forEach((d, index) => {
      const key = normalizeDirKey(d.path);
      const first = seen.get(key);
      if (first !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["directories", index, "path"],
          message: `duplicates privacy.directories.${first} ("${d.path}"); give each directory one label`,
        });
      } else {
        seen.set(key, index);
      }
    });
  });

const providerSchema = z
  .object({
    /** Provider family, one implementation each (C2, ADR-027). */
    kind: z.enum(PROVIDER_KINDS, {
      error: () => `must be one of: ${PROVIDER_KINDS.join(", ")}`,
    }),
    enabled: z.boolean().default(true),
    /** Required for cloud kinds; for `ollama` it defaults to OLLAMA_DEFAULT_BASE_URL (ADR-036). */
    baseUrl: z.url({ protocol: /^https?$/ }).optional(),
    /** Name of the environment variable / secrets.env entry holding the API key. */
    apiKeyEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, "must be an UPPER_SNAKE_CASE variable name")
      .optional(),
    location: z.enum(["local", "cloud"]),
    /**
     * Required, no default (M0.1 F3): every provider states whether it may receive personal data.
     * false → only `public` data is sent to it. local_only data additionally requires
     * location: local.
     */
    privacy: z
      .object(
        {
          allowPersonalData: z.boolean({
            error: () =>
              "is required and must be true or false — AMOS never assumes a provider may receive your data",
          }),
        },
        {
          error: () =>
            "is required: add `privacy: { allowPersonalData: false }` (or true if this provider may receive your personal data)",
        },
      )
      .strict(),
    models: z.record(z.string().min(1), modelCapabilitiesSchema).default({}),
  })
  .strict()
  .superRefine((provider, ctx) => {
    if (provider.baseUrl === undefined) {
      if (provider.kind !== "ollama") {
        ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "is required" });
      }
      if (provider.kind === "ollama" && provider.location !== "local") {
        ctx.addIssue({
          code: "custom",
          path: ["location"],
          message:
            "an 'ollama' provider is local-only in M1 and must use location: local (ADR-036)",
        });
      }
      return;
    }
    const url = new URL(provider.baseUrl);
    const loopback = isLoopbackHost(url.hostname);
    // Ollama is the local, privacy-preserving provider: in M1 it may never be a cloud endpoint,
    // and its baseUrl is the server root (AMOS uses Ollama's native /api/* routes) (ADR-036).
    if (provider.kind === "ollama") {
      if (provider.location !== "local" || !loopback) {
        ctx.addIssue({
          code: "custom",
          path: ["location"],
          message:
            "an 'ollama' provider is local-only in M1: use location: local and a loopback baseUrl such as http://127.0.0.1:11434 (ADR-036)",
        });
      }
      if (url.pathname !== "/" && url.pathname !== "") {
        ctx.addIssue({
          code: "custom",
          path: ["baseUrl"],
          message:
            "for 'ollama' must be the server root without a path, e.g. http://127.0.0.1:11434 (AMOS calls Ollama's native /api/* routes; remove a trailing /v1)",
        });
      }
    }
    // Credentials and query strings in a URL end up in config output and logs; providers get
    // their keys via apiKeyEnv (headers) only (M0.5 audit, SEC-04).
    if (url.username !== "" || url.password !== "") {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message:
          "must not contain a username or password; put the key in secrets.env and use apiKeyEnv",
      });
    }
    if (url.search !== "" || url.hash !== "") {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "must not contain a query string or fragment (keys never go in URLs)",
      });
    }
    if (url.protocol === "http:" && !loopback) {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "must use https:// unless it points at this machine (localhost)",
      });
    }
    if (provider.location === "local" && !loopback) {
      ctx.addIssue({
        code: "custom",
        path: ["location"],
        message: "a 'local' provider must point at localhost; remote endpoints are 'cloud'",
      });
    }
    // A loopback URL for a cloud-only family can only be a proxy to the cloud; calling it local
    // would let local_only data through the egress gate.
    if (CLOUD_ONLY_PROVIDER_KINDS.has(provider.kind) && provider.location !== "cloud") {
      ctx.addIssue({
        code: "custom",
        path: ["location"],
        message: `a '${provider.kind}' provider is a cloud service and must use location: cloud`,
      });
    }
  })
  .transform((provider) => ({
    ...provider,
    baseUrl: provider.baseUrl ?? OLLAMA_DEFAULT_BASE_URL,
  }));

/**
 * Money in config is a quoted decimal string ("0.05"), never a YAML number: YAML would turn 0.05
 * into a binary float (ADR-038 P1). The pattern allows at most six decimals.
 */
const usdString = (what: string) =>
  z
    .string({ error: () => `${what} must be a quoted decimal string such as "0.05"` })
    .regex(
      USD_DECIMAL_PATTERN,
      `${what} must be a quoted decimal USD string with at most 6 decimals, e.g. "0.05"`,
    );

/** µUSD for a string that already passed the pattern; null otherwise (its own issue is reported). */
const microOrNull = (value: unknown): number | null =>
  typeof value === "string" && USD_DECIMAL_PATTERN.test(value) ? parseUsd(value) : null;

/** Cloud opt-in (ADR-029 rule 1): off unless the owner turns it on. */
const cloudSchema = z
  .object({
    /** false (default): no cloud provider can receive anything, whatever providers.* says. */
    enabled: z.boolean().default(false),
  })
  .strict();

/**
 * Cumulative cloud spending limits in USD (ADR-029 C3, ADR-033 UTC periods). Defaults are the
 * approved ceilings; lower values are allowed, higher ones are refused (ADR-038 P8).
 */
const budgetSchema = z
  .object({
    perTaskUsd: usdString("budget.perTaskUsd").default("0.05"),
    perDayUsd: usdString("budget.perDayUsd").default("0.10"),
    perMonthUsd: usdString("budget.perMonthUsd").default("2.00"),
  })
  .strict()
  .superRefine((b, ctx) => {
    const task = microOrNull(b.perTaskUsd);
    const day = microOrNull(b.perDayUsd);
    const month = microOrNull(b.perMonthUsd);
    if (task === null || day === null || month === null) return;
    const ceilings: [keyof typeof b, number, number, string][] = [
      ["perTaskUsd", task, APPROVED_BUDGET_CEILINGS_MICRO_USD.task, "0.05"],
      ["perDayUsd", day, APPROVED_BUDGET_CEILINGS_MICRO_USD.day, "0.10"],
      ["perMonthUsd", month, APPROVED_BUDGET_CEILINGS_MICRO_USD.month, "2.00"],
    ];
    for (const [key, value, ceiling, text] of ceilings) {
      if (value > ceiling) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `cannot exceed the approved ceiling of $${text}; raising it needs an owner decision (ADR-029, ADR-038)`,
        });
      }
    }
    if (task > day) {
      ctx.addIssue({ code: "custom", path: ["perTaskUsd"], message: "cannot exceed perDayUsd" });
    }
    if (day > month) {
      ctx.addIssue({ code: "custom", path: ["perDayUsd"], message: "cannot exceed perMonthUsd" });
    }
  });

const priceUsd = (what: string) =>
  usdString(what).refine((v) => (microOrNull(v) ?? 0) <= MAX_PRICE_MICRO_USD_PER_MTOK, {
    message: `${what} cannot exceed $1000 per million tokens`,
  });

/**
 * Owner-entered USD prices per million tokens, each with the UTC date it applies from (ADR-029
 * rule 5). Several dated entries per model keep history; the latest one on or before a request's
 * UTC date is used. A cloud model without an applicable entry is never called.
 */
const priceEntrySchema = z
  .object({
    provider: z.string().regex(/^[a-z][a-z0-9-]*$/, "provider ids are lowercase-kebab"),
    model: z.string().min(1).max(256),
    inputUsdPerMillionTokens: priceUsd("inputUsdPerMillionTokens"),
    outputUsdPerMillionTokens: priceUsd("outputUsdPerMillionTokens"),
    effectiveFrom: z
      .string({ error: () => 'effectiveFrom must be a date such as "2026-12-01"' })
      .refine(isCalendarDate, "effectiveFrom must be a real date written YYYY-MM-DD"),
  })
  .strict();

/** Where AMOS looks for Ollama when the config does not say (loopback only). */
export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434";

export const configSchema = z
  .object({
    logging: loggingSchema.prefault({}),
    server: serverSchema.prefault({}),
    network: networkSchema.prefault({}),
    privacy: privacySchema.prefault({}),
    providers: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]*$/, "provider ids are lowercase-kebab"),
        providerSchema,
      )
      .default({}),
    cloud: cloudSchema.prefault({}),
    budget: budgetSchema.prefault({}),
    pricing: z.array(priceEntrySchema).default([]),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.pricing.forEach((entry, index) => {
      const provider = config.providers[entry.provider];
      if (provider === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["pricing", index, "provider"],
          message: `names no configured provider ("${entry.provider}")`,
        });
      } else if (provider.location !== "cloud") {
        ctx.addIssue({
          code: "custom",
          path: ["pricing", index, "provider"],
          message: "local providers have no price; prices apply to cloud providers only",
        });
      }
      const key = JSON.stringify([entry.provider, entry.model, entry.effectiveFrom]);
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["pricing", index],
          message: "duplicates another entry for the same provider, model and effectiveFrom",
        });
      }
      seen.add(key);
    });
  });

export type AmosConfig = z.infer<typeof configSchema>;
export type ProviderConfig = AmosConfig["providers"][string];

export function defaultConfig(): AmosConfig {
  return configSchema.parse({});
}
