
import { OPENCODE_PLUGIN_NAME, createOpencodePlugin } from './plugin.js';
import type { OpencodePluginContext, OpencodePluginDefinition } from './host.js';

export type OpencodeServerModule = OpencodePluginDefinition;

const module: OpencodeServerModule = Object.freeze({
  id: OPENCODE_PLUGIN_NAME,
  setup: (context: OpencodePluginContext) => createOpencodePlugin().setup(context),
});

export default module;
