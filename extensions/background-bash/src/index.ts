import { loadBackgroundBashConfig } from "./config";
import { backgroundBashWithConfig } from "./extension";

export default backgroundBashWithConfig(loadBackgroundBashConfig());
