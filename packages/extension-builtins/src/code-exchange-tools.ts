import type { JsonObject, VarinExtensionServiceProvision } from '@varin/extension-contract';

export const VARIN_BUILTIN_CODE_EXCHANGE_EXTENSION_ID = 'varin.builtin.code-exchange';
export const CODE_EXCHANGE_CAPABILITY = 'collaboration.code';
const text: JsonObject = { type: 'string', minLength: 1 };
const afterCurrent: JsonObject = { type: 'boolean', description: 'true snapshots the current files now and merges them after the recipient finishes its active turn; false or omitted merges immediately. Shared workspaces already see edits directly.' };
const files: JsonObject = { type: 'array', minItems: 1, items: { oneOf: [text, {
  type: 'object', additionalProperties: false, required: ['path', 'before', 'after'],
  properties: { path: text, before: { type: 'string' }, after: { type: 'string' } },
}] }, description: 'File paths or {path, before, after} hunks to exchange; omit to exchange all changes.' };
export const CODE_EXCHANGE_TOOL_DECLARATIONS: readonly VarinExtensionServiceProvision[] = [
  { id: 'varin.code.submit', version: 1, tool: {
    name: 'submit_code', operation: 'effect', completion: 'job', lifetime: 'thread', requirements: { source: 'physical', process: false },
    description: 'Send file changes from this isolated workspace to a related Agent (target accepts its short code; omit for the parent task). Optionally select files or hunks; returns applied results and any merge conflicts.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { target: text, files, afterCurrent }, },
    outputSchema: { type: 'object' },
  } },
  { id: 'varin.code.update', version: 1, tool: {
    name: 'update', operation: 'effect', completion: 'job', lifetime: 'thread', requirements: { source: 'physical', process: false },
    description: 'Pull file changes from a related Agent into this isolated workspace while preserving local edits (source accepts its short code; omit for the parent task). Optionally select files or hunks.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { source: text, files, afterCurrent }, },
    outputSchema: { type: 'object' },
  } },
];
