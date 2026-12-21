# account-failover

Automatic failover across ChatGPT subscription accounts.

Requests always use Pi's `openai` provider; the extension only chooses which account's login they carry. When the active account hits a usage or rate limit, Pi switches to the next account and continues the turn on the same model.

## Config

`~/.pi/agent/extension-config/account-failover.jsonc` (the folder is `PI_EXTENSION_CONFIG_DIR`):

```jsonc
{ "slots": ["openai", "openai-account-2"] }
```

- `openai` is always the first slot (the primary); the order is the failover order.
- Other slots are `openai-account-N`. All must be ChatGPT subscriptions.
- `openai` must stay signed in: Pi checks its login before every request, even when another account is active.
- If the config is missing or invalid, failover is disabled and Pi shows a warning at startup.

## Usage

- `/login`: each `openai-account-N` slot has its own login entry.
- `/account`: shows the active account. `/account openai-account-2` switches to it.
- `/model`, presets and thinking level are unaffected: models stay `openai/<model>` on every account.
- The footer shows the active account when it is not the primary.
- `/compact`: uses the active account. If it is out of quota, the summary runs on the next account.

## Behavior

- Fails over only on usage-limit or rate-limit errors, after Pi's own retries. It never fails over on cancellation, context overflow, or other errors.
- Tries each account at most once per failover chain. When every account has been tried, it stops.
- Accounts without a ChatGPT login are skipped.
- Never uses API keys, including `OPENAI_API_KEY`: `openai` chat requests fail unless the active account has a ChatGPT login. Other extensions that call OpenAI with their own credentials are not covered.
- The active account is kept in memory per session; `/new`, `/resume`, `/fork` and `/reload` start on the primary again.
