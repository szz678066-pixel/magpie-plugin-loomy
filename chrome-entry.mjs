import * as __orig from "./index.mjs";
import { wrapPluginModule } from "./wrap-chrome-oauth.mjs";
const __wrapped = wrapPluginModule(__orig, { namespace: "loomy" });
export const LoomyAuthPlugin = __wrapped["LoomyAuthPlugin"];
export const _internal = __wrapped["_internal"];
