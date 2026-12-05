# Phase 6: controlled real cloud requests (owner runbook)

_Last updated: 2026-12-05 (ADR-040)_

This runbook makes a **handful of real, billed requests**: per provider, one completion, one
8-token output-limit check and one invalid-key check. Each costs a fraction of a cent. The budget
guard enforces $0.05 per task, $0.10 per day and $2.00 per month whatever happens. Test **one
provider at a time**. Stop at the first surprise.

Recommended first: set a spending limit in each provider's console (the backstop, ADR-029).

## 1. Config (not secret)

Create the config file. On Windows it is `%APPDATA%\amos\config.yaml`; on Linux it is
`~/.config/amos/config.yaml`. `node src/cli/main.ts paths` prints the exact location. Content:

```yaml
cloud:
  enabled: false # set to true only for the test window, then back to false

providers:
  deepseek:
    kind: deepseek
    baseUrl: https://api.deepseek.com
    apiKeyEnv: DEEPSEEK_API_KEY
    location: cloud
    privacy:
      allowPersonalData: false
  qwen:
    kind: model-studio
    baseUrl: https://dashscope-intl.aliyuncs.com/compatible-mode/v1 # International (Singapore)
    apiKeyEnv: DASHSCOPE_API_KEY
    location: cloud
    privacy:
      allowPersonalData: false

pricing:
  # DeepSeek peak (higher) rates, cache-miss input; https://api-docs.deepseek.com/quick_start/pricing, read 2026-12-05
  - provider: deepseek
    model: deepseek-flash
    inputUsdPerMillionTokens: "0.30"
    outputUsdPerMillionTokens: "1.20"
    effectiveFrom: "2026-12-05"
  # Model Studio International (Singapore), 0-256K input tier; https://www.alibabacloud.com/help/en/model-studio/model-pricing, read 2026-12-05
  - provider: qwen
    model: qwen-flash
    inputUsdPerMillionTokens: "0.05"
    outputUsdPerMillionTokens: "0.40"
    effectiveFrom: "2026-12-05"
```

- **Model Studio:**
  - Use the base URL of the region your API key was created in.
  - The prices above are for **International (Singapore)**. If your key is in another region,
    change both the URL and the price from the official pricing page for that region. A wrong
    region gives HTTP 401.
  - The workspace domain
    `https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` also works.
- **Prices** are the official rates read on 2026-12-05 (DeepSeek: the higher, peak rate). If a
  provider has changed its prices, update them first.

## 2. API keys (secret): never in chat, Git, MemoryHub or a shell command

Open the secrets file in an editor, so the key never enters shell history.

Windows (PowerShell):

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\amos" | Out-Null
notepad "$env:APPDATA\amos\secrets.env"
```

Linux:

```sh
mkdir -p ~/.config/amos && chmod 700 ~/.config/amos
nano ~/.config/amos/secrets.env && chmod 600 ~/.config/amos/secrets.env
```

Put one key per line, with no quotes or spaces:

```text
DEEPSEEK_API_KEY=<paste your DeepSeek key here>
DASHSCOPE_API_KEY=<paste your Model Studio key here>
```

## 3. Check without sending anything

From the AmosAI folder:

```sh
node scripts/cloud-smoke.ts plan --provider deepseek --model deepseek-flash
node scripts/cloud-smoke.ts offline-checks --provider deepseek --model deepseek-flash
```

Expect:

- `key DEEPSEEK_API_KEY: present (not shown)`;
- a price line;
- four `PASS` lines from `offline-checks`, including `network requests attempted: 0`.

## 4. DeepSeek: real requests

1. Set `cloud.enabled: true` in `config.yaml`.
2. Run, one at a time:

   ```sh
   node scripts/cloud-smoke.ts health   --provider deepseek --model deepseek-flash
   node scripts/cloud-smoke.ts complete --provider deepseek --model deepseek-flash --real
   node scripts/cloud-smoke.ts limit    --provider deepseek --model deepseek-flash --real
   node scripts/cloud-smoke.ts bad-key  --provider deepseek --model deepseek-flash --real
   ```

3. Set `cloud.enabled: false` again.

Stop if:

- `complete` fails;
- the settled cost is above the reservation;
- `usage_anomaly` is not null;
- `API key found` says YES.

Each output line contains no secret, so you can share the output.

## 5. Model Studio: real requests

Use **China (Beijing)** (owner decision, 2026-12-05; ADR-040):

- base URL `https://dashscope.aliyuncs.com/compatible-mode/v1`;
- a key created in the **Beijing** region;
- price `qwen-flash` at $0.03 input / $0.25 output (¥0.15 / ¥1.50 converted at 6.0 CNY per USD).

Replace the Singapore `qwen` entry in the template above accordingly. Then use the same steps with
`--provider qwen --model qwen-flash`, **only after you explicitly authorise the first request**.

## What each check proves

| Command          | Proves                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `plan`           | Config, key presence (never its value), price and worst-case reservation                                    |
| `offline-checks` | Cloud-disabled, `local_only` and unpriced-model refusals reserve and send nothing                           |
| `health`         | Authenticated `GET /models` with no user data                                                               |
| `complete`       | One real completion: reported usage, cost settled against the reservation, ledger, budget left, no key leak |
| `limit`          | `max_tokens` is honoured with thinking off: finish `length`, at most 8 output tokens reported               |
| `bad-key`        | An invalid key gives an `auth` error; the reservation is kept as unverified                                 |

Timeouts, cancellation, oversized and malformed responses are tested against fake servers
(`npm run check`). They are not provoked against the real services.
