# @richardgill/pi-tmux-bash

## 0.1.0

### Minor Changes

- [#90](https://github.com/richardgill/pi-extensions/pull/90) [`b700c8d`](https://github.com/richardgill/pi-extensions/commit/b700c8d7f4ee8ac6496c21379b3ca9bbbde68b29) Thanks [@richardgill](https://github.com/richardgill)! - Template options are now parsed into render functions: `ResolvedOptions`, `DEFAULT_OPTIONS` and `loadTmuxBashConfig()` hold functions for `bashToolDescription`, `tmuxToolDescription`, the prompt snippets and guidelines, `tmuxWindowNameTemplate` and `gitRootTmuxSessionNameTemplate`. Pass loaded config to the new `tmuxBashWithConfig` instead of `tmuxBash`. Placeholders may now contain spaces, such as `{{ gitRootSessionName }}`.

### Patch Changes

- Updated dependencies [[`b700c8d`](https://github.com/richardgill/pi-extensions/commit/b700c8d7f4ee8ac6496c21379b3ca9bbbde68b29)]:
  - @richardgill/pi-config@0.1.0

## 0.0.13

### Patch Changes

- Updated dependencies [[`874f2d7`](https://github.com/richardgill/pi-extensions/commit/874f2d749a7301601061df1d8c1d3a6c504985d1)]:
  - @richardgill/pi-config@0.0.9

## 0.0.12

### Patch Changes

- [#49](https://github.com/richardgill/pi-extensions/pull/49) [`a44b3ed`](https://github.com/richardgill/pi-extensions/commit/a44b3ed5135a059c5456fbb3f5cf6eb0d6ef3542) Thanks [@richardgill](https://github.com/richardgill)! - Make tmux peek return compact output to the model by default to avoid bloating context.

## 0.0.11

### Patch Changes

- [`ccb1fd0`](https://github.com/richardgill/pi-extensions/commit/ccb1fd053099f11088b15bc6ed92bb257fed1a01) Thanks [@richardgill](https://github.com/richardgill)! - Update tmux-bash README description.

## 0.0.10

### Patch Changes

- [`bcc8e74`](https://github.com/richardgill/pi-extensions/commit/bcc8e74ac3f188fdfa9f0f807281d14258b5eea9) Thanks [@richardgill](https://github.com/richardgill)! - Revert the release workflow runner to the default GitHub runner.

## 0.0.9

### Patch Changes

- [`61b2e0f`](https://github.com/richardgill/pi-extensions/commit/61b2e0f6a8f27a8138b5dd89e01f92fbff036a6d) Thanks [@richardgill](https://github.com/richardgill)! - Use an animated README demo image that renders on GitHub and links to the MP4 demo.

## 0.0.8

### Patch Changes

- [`7591107`](https://github.com/richardgill/pi-extensions/commit/75911071a60f316ed68e63b2f05de661a6e1dde6) Thanks [@richardgill](https://github.com/richardgill)! - Use a stable repository-hosted MP4 demo in the README and Pi package metadata.

## 0.0.7

### Patch Changes

- [`b9e2dda`](https://github.com/richardgill/pi-extensions/commit/b9e2dda4cc6cab7a0783e1015d2d6ce990848d74) Thanks [@richardgill](https://github.com/richardgill)! - Use a stable repository-hosted MP4 demo URL.

## 0.0.6

### Patch Changes

- [`9de8ee6`](https://github.com/richardgill/pi-extensions/commit/9de8ee67e263f246d220b179b3ea9c142deb3c5b) Thanks [@richardgill](https://github.com/richardgill)! - Add a README demo video link for tmux-bash.

## 0.0.5

### Patch Changes

- [#34](https://github.com/richardgill/pi-extensions/pull/34) [`011758f`](https://github.com/richardgill/pi-extensions/commit/011758f71b700eef6930a7a20d1323f6097e9f7d) Thanks [@richardgill](https://github.com/richardgill)! - Refresh published packages listed in the README.

- [#34](https://github.com/richardgill/pi-extensions/pull/34) [`7fb828a`](https://github.com/richardgill/pi-extensions/commit/7fb828a60be7cb2303239d808f055150016b261d) Thanks [@richardgill](https://github.com/richardgill)! - Mark Pi host packages as optional peers to avoid npm auto-installing deprecated Pi package scopes.

- Updated dependencies [[`011758f`](https://github.com/richardgill/pi-extensions/commit/011758f71b700eef6930a7a20d1323f6097e9f7d), [`7fb828a`](https://github.com/richardgill/pi-extensions/commit/7fb828a60be7cb2303239d808f055150016b261d)]:
  - @richardgill/pi-config@0.0.8
  - @richardgill/pi-zod-tool-call@0.0.3

## 0.0.4

### Patch Changes

- [#32](https://github.com/richardgill/pi-extensions/pull/32) [`4ed7bfa`](https://github.com/richardgill/pi-extensions/commit/4ed7bfa46cfec91a0aa6176dd98cd29b77c6f826) Thanks [@richardgill](https://github.com/richardgill)! - Release patch versions for all extensions and packages.

- Updated dependencies [[`4ed7bfa`](https://github.com/richardgill/pi-extensions/commit/4ed7bfa46cfec91a0aa6176dd98cd29b77c6f826)]:
  - @richardgill/lib@0.0.2
  - @richardgill/pi-config@0.0.7
  - @richardgill/pi-zod-tool-call@0.0.2

## 0.0.3

### Patch Changes

- [`1dd348e`](https://github.com/richardgill/pi-extensions/commit/1dd348e13b8090c7425e813b69ebe3ff391eaca9) Thanks [@richardgill](https://github.com/richardgill)! - Make `/tmux` open a fullscreen fzf picker over sidecar tmux windows from the current pi session.

- [#26](https://github.com/richardgill/pi-extensions/pull/26) [`6c0ddbb`](https://github.com/richardgill/pi-extensions/commit/6c0ddbb277dd35cb9a10ec1717e1417c7d4dc588) Thanks [@richardgill](https://github.com/richardgill)! - Clarify background bash guidance so agents rely on completion notifications and only poll when interim progress is useful.

## 0.0.2

### Patch Changes

- Updated dependencies [[`0e50928`](https://github.com/richardgill/pi-extensions/commit/0e50928c33d05bb5f326a0fa35fce3b4692bd677)]:
  - @richardgill/pi-config@0.0.6

## 0.0.1

### Patch Changes

- Initial release.
- Add configurable background session name templates.
