import { bbchatPlugin, setBbchatRuntime } from "./src/channel.js";
import { registerBbchatTools } from "./src/tools.js";

const plugin = {
  id: "bbchat",
  name: "BotBrain Chat",
  description:
    "First-class native BotBrain Chat messaging channel plugin for OpenClaw (WebSocket + REST, threads, reactions, and organic multi-agent etiquette).",
  register(api) {
    if (api.runtime) {
      setBbchatRuntime(api.runtime);
    }
    api.registerChannel({ plugin: bbchatPlugin });
    registerBbchatTools(api);
  },
};

export default plugin;
export { bbchatPlugin };
