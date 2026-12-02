import type { JsonObject, VarinExtensionServiceProvision } from '@varin/extension-contract';
export const VARIN_BUILTIN_SCRIPT_EXTENSION_ID = 'varin.builtin.scripts';
export const SCRIPT_CAPABILITY = 'scripts.execute';
const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', additionalProperties: false, properties, required });
const identity = { type: 'string', minLength: 1 };
const declaration = (method: string, description: string, inputSchema: JsonObject, environment = false): VarinExtensionServiceProvision => ({
  id: `varin.script.${method}`, version: 1,
  tool: { name: `script_${method}`, description, inputSchema, outputSchema: { type: 'object' }, operation: 'effect',
    requirements: { source: 'physical', process: true }, completion: environment ? 'job' : 'result',
    ...(environment ? { lifetime: 'environment' as const } : {}) },
});
/** The installed ordinary services and actual Host domain consume these same declarations. */
export const SCRIPT_TOOL_DECLARATIONS = [
  declaration('open', 'Open a persistent Node.js environment in this conversation\'s working location and return its environmentId. Code runs unrestricted, with real effects on files, processes and the network; it is not a sandbox. Code left running, such as timers, keeps acting between cells. Variables persist across script_run cells until the environment closes: through script_close, when this run ends, or when the Host restarts.', schema({ cwd: { type: 'string' } }), true),
  declaration('run', 'Run async JavaScript in an open environment (environmentId). Give each cell a short title in the user\'s language saying what it does, not whether it worked. Top-level variables persist across cells: let and const cannot be declared twice, so assign to existing variables, use var, or wrap temporaries in a block { … }; write ({ … }) to return an object. print and console add text to the result; emitImage({media_type, data_base64}) adds an image. tools.invoke({callId, name, arguments}) calls your tools with their usual permissions. A rejected call returns receipt.error with completion.kind \'not_dispatched\' and the cell continues; transport and closed-environment errors reject the Promise. Read results through completion.kind and completion.content.data; process calls return \'job_accepted\' with operation_id, and their status and exit code are in completion.content.data. Images from nested calls are shown only when you pass part.media to emitImage. A failed cell may still have created top-level names. Cancelling a cell or reaching its timeout closes the environment. When a cell\'s outcome is unknown, check its effects instead of running it again.', schema({ environmentId: identity, title: { type: 'string', description: 'Brief user-facing task label for this script cell.' }, script: { type: 'string', description: 'JavaScript source. Bindings persist in this environmentId; assign to reuse them or use block-local temporaries.' }, timeoutMs: { type: 'integer', minimum: 0 } }, ['environmentId', 'script'])),
  declaration('close', 'Close a script environment and stop its processes. Processes started through tools.invoke keep running on their own. To continue, open a new environment rather than rerunning old cells.', schema({ environmentId: identity }, ['environmentId'])),
] as const;
