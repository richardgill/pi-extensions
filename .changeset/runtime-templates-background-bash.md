---
"@richardgill/pi-background-bash": minor
---

Prompt templates are rendered once through pi-config runtime templates. Pass loaded config to the new `backgroundBashWithConfig` instead of `backgroundBash`, so rendered prompts are not parsed as templates again.
