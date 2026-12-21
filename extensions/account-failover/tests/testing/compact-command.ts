// Test-only extension: `/compact` is interactive-only, so print mode compacts through this command.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default (pi: ExtensionAPI) => {
  pi.registerCommand("test-compact", {
    description: "Compact the session and wait for the result",
    handler: (_args, ctx) =>
      new Promise<void>((resolve) => {
        ctx.compact({ onComplete: () => resolve(), onError: () => resolve() });
      }),
  });
};
