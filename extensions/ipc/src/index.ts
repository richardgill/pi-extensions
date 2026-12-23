import { loadConfigOrDefault } from "@richardgill/pi-config";

import { IpcConfigSchema } from "./config";
import { ipcWithConfig } from "./extension";

export * from "./extension";

const config = loadConfigOrDefault({
  filename: "ipc.jsonc",
  schema: IpcConfigSchema,
});

export default (pi: Parameters<typeof ipcWithConfig>[0]): void => ipcWithConfig(pi, config);
