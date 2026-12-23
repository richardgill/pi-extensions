# @richardgill/pi-config

## 0.1.0

### Minor Changes

- [#90](https://github.com/richardgill/pi-extensions/pull/90) [`b700c8d`](https://github.com/richardgill/pi-extensions/commit/b700c8d7f4ee8ac6496c21379b3ca9bbbde68b29) Thanks [@richardgill](https://github.com/richardgill)! - Add `runtimeVariables` to `templatedString`: the field is checked on load and parsed into a typed render function. Add a pure `@richardgill/pi-config/template` export with `checkTemplate`, `renderTemplate` and `templateVariables`, usable without Pi or Node APIs.

## 0.0.9

### Patch Changes

- [#70](https://github.com/richardgill/pi-extensions/pull/70) [`874f2d7`](https://github.com/richardgill/pi-extensions/commit/874f2d749a7301601061df1d8c1d3a6c504985d1) Thanks [@yearth](https://github.com/yearth)! - Declare Zod as a runtime dependency so Pi managed installs can load pi-config without relying on dependency hoisting.

## 0.0.8

### Patch Changes

- [#34](https://github.com/richardgill/pi-extensions/pull/34) [`011758f`](https://github.com/richardgill/pi-extensions/commit/011758f71b700eef6930a7a20d1323f6097e9f7d) Thanks [@richardgill](https://github.com/richardgill)! - Refresh published packages listed in the README.

- [#34](https://github.com/richardgill/pi-extensions/pull/34) [`7fb828a`](https://github.com/richardgill/pi-extensions/commit/7fb828a60be7cb2303239d808f055150016b261d) Thanks [@richardgill](https://github.com/richardgill)! - Mark Pi host packages as optional peers to avoid npm auto-installing deprecated Pi package scopes.

## 0.0.7

### Patch Changes

- [#32](https://github.com/richardgill/pi-extensions/pull/32) [`4ed7bfa`](https://github.com/richardgill/pi-extensions/commit/4ed7bfa46cfec91a0aa6176dd98cd29b77c6f826) Thanks [@richardgill](https://github.com/richardgill)! - Release patch versions for all extensions and packages.

## 0.0.6

### Patch Changes

- [#20](https://github.com/richardgill/pi-extensions/pull/20) [`0e50928`](https://github.com/richardgill/pi-extensions/commit/0e50928c33d05bb5f326a0fa35fce3b4692bd677) Thanks [@richardgill](https://github.com/richardgill)! - Add `PI_EXTENSION_CONFIG_DIR` as an extension config folder override before Pi's agent directory.

## 0.0.5

### Patch Changes

- [#15](https://github.com/richardgill/pi-extensions/pull/15) [`43f9a8c`](https://github.com/richardgill/pi-extensions/commit/43f9a8c69fd729f02b35ebf2a86474bf618cc8ce) Thanks [@richardgill](https://github.com/richardgill)! - Add Zod-tagged config string templating and use it for bash timeout guard prompt config.

## 0.0.4

### Patch Changes

- [`d405126`](https://github.com/richardgill/pi-extensions/commit/d405126008e6ef9a0c7d5dd061637f381fbe6efa) Thanks [@richardgill](https://github.com/richardgill)! - Publish package homepage metadata.

## 0.0.3

### Patch Changes

- [`3d3206a`](https://github.com/richardgill/pi-extensions/commit/3d3206a0d9896d1756acda4c8bfad759fd4d430a) Thanks [@richardgill](https://github.com/richardgill)! - Patch release for pi extension package updates.

## 0.0.2

### Patch Changes

- [`60a17ed`](https://github.com/richardgill/pi-extensions/commit/60a17ede3a3ea645753040c320a8596ccf7460bb) Thanks [@richardgill](https://github.com/richardgill)! - Patch release for all workspace packages.

## 0.0.1

### Patch Changes

- [`d1b0806`](https://github.com/richardgill/pi-extensions/commit/d1b0806a3d752ccd3c93170cfa1ce04987c3206d) Thanks [@richardgill](https://github.com/richardgill)! - Publish the preset and sub-pi packages under the @richardgill npm scope.
