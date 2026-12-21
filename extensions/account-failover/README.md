# account-failover

Automatic same-model failover across ChatGPT subscription accounts.

When the active account hits a usage or rate limit, Pi switches to the same model on the next account and continues the turn.

## Config

`~/.pi/agent/extension-config/account-failover.jsonc`:

```jsonc
{ "slots": ["openai", "openai-account-2"] }
```

- The first slot is the primary; the order is the failover order.
- Slots are `openai` or `openai-account-N`. All must be ChatGPT subscriptions.
- If the config is missing or invalid, failover is disabled and Pi shows a warning at startup.

## Usage

- `/login`: each `openai-account-N` slot has its own login entry.
- `/model`: pick any slot manually, e.g. `openai-account-2/gpt-6.3-astra`.
- `/compact`: works on any slot. If the active account is out of quota, the summary runs on the next slot.

## Behavior

- Fails over only on usage-limit or rate-limit errors, after Pi's own retries. It never fails over on cancellation, context overflow, or other errors.
- Tries each slot at most once per failover chain. When every slot has been tried, it stops.
- Slots without a ChatGPT login are skipped.
- Failover never uses API keys, including `OPENAI_API_KEY`.
- Slot requests omit fields that ChatGPT subscriptions reject, and set reasoning effort directly.
