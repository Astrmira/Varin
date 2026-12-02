import { parseVarinToolJson, type JsonValue, type VarinExtensionToolDeclaration } from '@varin/extension-contract';
import { object } from './model-references.js';

type Configuration = NonNullable<VarinExtensionToolDeclaration['afterRun']>;
export interface DeliveryInput {
  mode: 'once' | 'rule';
  connection?: string;
  artifacts: string[];
}

export interface DeliveryReview {
  mode: DeliveryInput['mode'];
  action: string;
  connection?: string;
  includeReply: boolean;
  artifacts: string[];
  fields: Array<{ label: string; value: JsonValue }>;
}

export function reviewDelivery(tool: VarinExtensionToolDeclaration, input: JsonValue, delivery: DeliveryInput,
  selection: Pick<DeliveryReview, 'connection' | 'artifacts'>): DeliveryReview {
  const properties = object(tool.inputSchema) && object(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const fields = Object.entries(object(input) ? input : { input }).map(([key, value]) => {
    const schema = properties[key];
    return { label: object(schema) && typeof schema.title === 'string' ? schema.title : key, value: value as JsonValue };
  });
  return { mode: delivery.mode, action: tool.description, includeReply: tool.afterRun!.includeReply, fields, ...selection };
}

/** Local JSON pointers in the plugin's schema still address its own input. */
function embedSchema(schema: JsonValue): JsonValue {
  if (!object(schema) || typeof schema.$id === 'string') return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    if (['$ref', '$dynamicRef', '$recursiveRef'].includes(key) && typeof value === 'string' && (value === '#' || value.startsWith('#/')))
      return [key, '#/properties/input' + value.slice(1)];
    if (['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'].includes(key) && object(value))
      return [key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, embedSchema(child as JsonValue)]))];
    if (['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'].includes(key) && Array.isArray(value)) return [key, value.map(embedSchema)];
    return [key, ['items', 'additionalItems', 'contains', 'propertyNames', 'additionalProperties', 'unevaluatedProperties',
      'unevaluatedItems', 'not', 'if', 'then', 'else'].includes(key) ? embedSchema(value as JsonValue) : value];
  }));
}

export function deferredEffectSchema(input: JsonValue, configuration: Configuration): JsonValue {
  const account = configuration.credentials === 'required';
  return {
    type: 'object', additionalProperties: false, required: account ? ['input', 'delivery'] : ['input'],
    properties: {
      input: embedSchema(input),
      delivery: {
        type: 'object', additionalProperties: false,
        ...(account && { required: ['connection'] }),
        properties: {
          mode: { enum: ['once', 'rule'], description: 'Omit for this task only. Use rule when the user asks to do this after future successful tasks in this conversation branch. A rule opens a Save control in chat and does not run the action now.' },
          ...(account && { connection: { type: 'string', description: 'Connection returned by this plugin for the chosen account.' } }),
          ...(configuration.artifacts && { artifacts: { type: 'array', items: { type: 'string' },
            description: 'Use the original item: or file: references from Varin for any specific results to include.' } }),
        },
      },
    },
  };
}

export function readDeferredEffectInput(raw: unknown, configuration: Configuration): { input: JsonValue; delivery: DeliveryInput } {
  const value = parseVarinToolJson(raw);
  if (!object(value) || !Object.hasOwn(value, 'input') || Object.keys(value).some(key => key !== 'input' && key !== 'delivery'))
    throw new Error('Provide input for the action and optional delivery settings');
  const delivery = value.delivery ?? {};
  if (!object(delivery) || Object.keys(delivery).some(key => !['mode', 'connection', 'artifacts'].includes(key))
    || delivery.mode !== undefined && delivery.mode !== 'once' && delivery.mode !== 'rule')
    throw new Error('Select delivery once or save a rule');
  const { connection, artifacts = [] } = delivery;
  if (configuration.credentials === 'required' ? typeof connection !== 'string' || !connection : connection !== undefined)
    throw new Error('Select a connection for this action');
  if (!Array.isArray(artifacts) || !artifacts.every((ref): ref is string => typeof ref === 'string' && /^(item|file):/.test(ref))
    || artifacts.length > 0 && !configuration.artifacts) throw new Error('Use the original result references returned by Varin');
  return { input: value.input as JsonValue, delivery: { mode: delivery.mode === 'rule' ? 'rule' : 'once',
    ...(typeof connection === 'string' && { connection }), artifacts } };
}
