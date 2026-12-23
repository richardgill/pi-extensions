---
"@richardgill/pi-config": minor
---

Add `runtimeVariables` to `templatedString`: the field is checked on load and parsed into a typed render function. Add a pure `@richardgill/pi-config/template` export with `checkTemplate`, `renderTemplate` and `templateVariables`, usable without Pi or Node APIs.
