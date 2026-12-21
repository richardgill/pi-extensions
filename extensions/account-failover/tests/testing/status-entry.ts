// Test-only extension: like process-info, append a metadata entry after every run, before settling.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default (pi: ExtensionAPI) => {
  pi.on("agent_end", () => pi.appendEntry("test-status", { settled: false }));
};
