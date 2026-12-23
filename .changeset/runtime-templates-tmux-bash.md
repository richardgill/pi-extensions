---
"@richardgill/pi-tmux-bash": minor
---

Template options are now parsed into render functions: `ResolvedOptions`, `DEFAULT_OPTIONS` and `loadTmuxBashConfig()` hold functions for `bashToolDescription`, `tmuxToolDescription`, the prompt snippets and guidelines, `tmuxWindowNameTemplate` and `gitRootTmuxSessionNameTemplate`. Pass loaded config to the new `tmuxBashWithConfig` instead of `tmuxBash`. Placeholders may now contain spaces, such as `{{ gitRootSessionName }}`.
