import { loadTmuxBashConfig } from "./config";
import { tmuxBashWithConfig } from "./extension";

export default tmuxBashWithConfig(loadTmuxBashConfig());
