# @richardgill/pi-background-bash

## 0.1.0

### Minor Changes

- [#90](https://github.com/richardgill/pi-extensions/pull/90) [`b700c8d`](https://github.com/richardgill/pi-extensions/commit/b700c8d7f4ee8ac6496c21379b3ca9bbbde68b29) Thanks [@richardgill](https://github.com/richardgill)! - Prompt templates are rendered once through pi-config runtime templates. Pass loaded config to the new `backgroundBashWithConfig` instead of `backgroundBash`, so rendered prompts are not parsed as templates again.

### Patch Changes

- Updated dependencies [[`b700c8d`](https://github.com/richardgill/pi-extensions/commit/b700c8d7f4ee8ac6496c21379b3ca9bbbde68b29)]:
  - @richardgill/pi-config@0.1.0

## 0.0.3

### Patch Changes

- [#71](https://github.com/richardgill/pi-extensions/pull/71) [`bce72e0`](https://github.com/richardgill/pi-extensions/commit/bce72e074b36c708d876fdba294d62186552cdba) Thanks [@0xBB2B](https://github.com/0xBB2B)! - Prevent an automatic background process-group cleanup permission error from terminating the Pi session.

- Updated dependencies [[`874f2d7`](https://github.com/richardgill/pi-extensions/commit/874f2d749a7301601061df1d8c1d3a6c504985d1)]:
  - @richardgill/pi-config@0.0.9

## 0.0.2

### Patch Changes

- [`78fda56`](https://github.com/richardgill/pi-extensions/commit/78fda565e261c32d20f2211a098eab003a410e87) Thanks [@richardgill](https://github.com/richardgill)! - Clarify that background process completion is reported automatically without polling or sleep commands.
