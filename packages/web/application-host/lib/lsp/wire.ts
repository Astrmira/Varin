import type { LanguageResource } from './mapping.js';
import type { LanguageViewId } from './supervisor.js';

interface CapabilityObject extends Record<string, unknown> {
  commands?: unknown;
  firstTriggerCharacter?: unknown;
  full?: unknown;
  legend?: { tokenModifiers?: unknown; tokenTypes?: unknown };
  moreTriggerCharacter?: unknown;
  range?: unknown;
  resolveProvider?: boolean;
  retriggerCharacters?: unknown;
  triggerCharacters?: unknown;
}

export interface ServerCapabilities extends Record<string, unknown> {
  codeActionProvider?: CapabilityObject;
  completionProvider?: CapabilityObject;
  documentOnTypeFormattingProvider?: CapabilityObject;
  inlayHintProvider?: CapabilityObject;
  documentLinkProvider?: CapabilityObject;
  semanticTokensProvider?: CapabilityObject | true;
  signatureHelpProvider?: CapabilityObject;
}

export interface LanguageRequest extends Record<string, unknown> {
  arguments?: unknown[];
  changes?: Array<{ from: number; insert: string; to: number }>;
  code?: unknown;
  color?: unknown;
  command?: string;
  content?: string;
  contentRevision?: string;
  diagnostics?: Array<Record<string, unknown>>;
  documentVersion?: number;
  expectedRevision?: string;
  expectedViewRevision?: number;
  formatting?: unknown;
  /** Token for a CallHierarchyItem held by the session (callHierarchy requests). */
  itemToken?: string;
  languageId?: string;
  newName?: string;
  position?: unknown;
  positions?: unknown[];
  providerId?: string;
  query?: string;
  range?: unknown;
  reason?: string;
  resolveToken?: string;
  resource?: LanguageResource;
  source?: string;
  fixed?: boolean;
  documentLanguageId?: string;
  warmOnly?: boolean;
  triggerCharacter?: string;
  triggerKind?: string;
  view?: LanguageViewId;
}

export const asRecord = (value: unknown): Record<string, unknown> | null => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
);

export const asCapabilities = (value: unknown): ServerCapabilities => {
  const record = asRecord(value);
  return record ? record as ServerCapabilities : {};
};

const SEMANTIC_TOKEN_TYPES = [
  'namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter',
  'variable', 'property', 'enumMember', 'event', 'function', 'method', 'macro', 'label',
  'comment', 'string', 'keyword', 'number', 'regexp', 'operator', 'decorator',
];
const SEMANTIC_TOKEN_MODIFIERS = [
  'declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async',
  'modification', 'documentation', 'defaultLibrary',
];
const CODE_ACTION_KINDS = [
  '', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.move',
  'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll',
];

export const supportsMethod = (capability: ServerCapabilities, method: string, request: LanguageRequest): boolean => {
  if (method === 'workspace/executeCommand') {
    const commands = asRecord(capability.executeCommandProvider)?.commands;
    return typeof request.command === 'string' && Array.isArray(commands) && commands.includes(request.command);
  }
  if (method === 'completionItem/resolve') {
    return capability.completionProvider?.resolveProvider === true;
  }
  if (method === 'codeAction/resolve') {
    return capability.codeActionProvider?.resolveProvider === true;
  }
  if (method === 'inlayHint/resolve') {
    return capability.inlayHintProvider?.resolveProvider === true;
  }
  if (method === 'documentLink/resolve') {
    return capability.documentLinkProvider?.resolveProvider === true;
  }
  if (method === 'textDocument/semanticTokens/full') {
    const provider = capability.semanticTokensProvider;
    return provider === true || provider?.full === true || typeof provider?.full === 'object';
  }
  if (method === 'textDocument/semanticTokens/range') {
    const provider = capability.semanticTokensProvider;
    return provider === true || provider?.range === true || typeof provider?.range === 'object';
  }
  const key = ({
    'textDocument/completion': 'completionProvider',
    'textDocument/hover': 'hoverProvider',
    'textDocument/signatureHelp': 'signatureHelpProvider',
    'textDocument/definition': 'definitionProvider',
    'textDocument/references': 'referencesProvider',
    'textDocument/documentSymbol': 'documentSymbolProvider',
    'workspace/symbol': 'workspaceSymbolProvider',
    'textDocument/rename': 'renameProvider',
    'textDocument/codeAction': 'codeActionProvider',
    'textDocument/formatting': 'documentFormattingProvider',
    'textDocument/rangeFormatting': 'documentRangeFormattingProvider',
    'textDocument/onTypeFormatting': 'documentOnTypeFormattingProvider',
    'textDocument/inlayHint': 'inlayHintProvider',
    'textDocument/documentHighlight': 'documentHighlightProvider',
    'textDocument/diagnostic': 'diagnosticProvider',
    'textDocument/foldingRange': 'foldingRangeProvider',
    'textDocument/selectionRange': 'selectionRangeProvider',
    'textDocument/documentLink': 'documentLinkProvider',
    'textDocument/documentColor': 'colorProvider',
    'textDocument/colorPresentation': 'colorProvider',
    'textDocument/prepareCallHierarchy': 'callHierarchyProvider',
    'callHierarchy/incomingCalls': 'callHierarchyProvider',
    'callHierarchy/outgoingCalls': 'callHierarchyProvider',
  } as Record<string, string>)[method];
  if (!key) return true;
  const value = capability[key];
  return value === true || typeof value === 'object';
};

export const initializeParams = (rootUri: string, workspaceName: string, initializationOptions?: Record<string, unknown>) => ({
  processId: null,
  rootUri: rootUri,
  capabilities: {
    window: { workDoneProgress: true },
    textDocument: {
      synchronization: { dynamicRegistration: false },
      completion: {
        completionItem: {
          snippetSupport: true,
          commitCharactersSupport: true,
          deprecatedSupport: true,
          preselectSupport: true,
          documentationFormat: ['markdown', 'plaintext'],
          insertReplaceSupport: true,
          resolveSupport: {
            properties: ['documentation', 'detail', 'additionalTextEdits', 'command'],
          },
          tagSupport: { valueSet: [1] },
        },
        contextSupport: true,
      },
      hover: { contentFormat: ['markdown', 'plaintext'] },
      signatureHelp: {
        signatureInformation: {
          documentationFormat: ['markdown', 'plaintext'],
          parameterInformation: { labelOffsetSupport: true },
          activeParameterSupport: true,
        },
        contextSupport: true,
      },
      definition: {},
      references: {},
      callHierarchy: { dynamicRegistration: false },
      rename: {},
      codeAction: {
        codeActionLiteralSupport: {
          codeActionKind: { valueSet: CODE_ACTION_KINDS },
        },
        dataSupport: true,
        disabledSupport: true,
        isPreferredSupport: true,
        resolveSupport: { properties: ['edit', 'command'] },
      },
      documentSymbol: { hierarchicalDocumentSymbolSupport: true, tagSupport: { valueSet: [1] } },
      formatting: {},
      rangeFormatting: {},
      onTypeFormatting: {},
      semanticTokens: {
        requests: { range: true, full: true },
        tokenTypes: SEMANTIC_TOKEN_TYPES,
        tokenModifiers: SEMANTIC_TOKEN_MODIFIERS,
        formats: ['relative'],
        overlappingTokenSupport: false,
        multilineTokenSupport: true,
      },
      inlayHint: { dynamicRegistration: false, resolveSupport: { properties: ['tooltip', 'textEdits', 'label.tooltip', 'label.location', 'label.command'] } },
      documentHighlight: {},
      foldingRange: { lineFoldingOnly: false },
      selectionRange: {},
      documentLink: { tooltipSupport: true },
      colorProvider: {},
      publishDiagnostics: { versionSupport: true, relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
      diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
    },
    workspace: {
      configuration: true,
      workspaceFolders: true,
      symbol: { resolveSupport: { properties: ['location.range'] }, tagSupport: { valueSet: [1] } },
      workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'], failureHandling: 'undo', changeAnnotationSupport: { groupsOnLabel: true } },
      executeCommand: { dynamicRegistration: false },
    },
  },
  workspaceFolders: [{ uri: rootUri, name: workspaceName }],
  ...(initializationOptions ? { initializationOptions } : {}),
});

const completionTriggerKind = (value: unknown): number => {
  if (value === 'triggerCharacter') return 2;
  if (value === 'incomplete') return 3;
  return 1;
};

export const featureParams = (method: string, request: LanguageRequest, uri?: string) => {
  if (method === 'workspace/symbol') return { query: request.query ?? '' };
  if (method === 'textDocument/completion') {
    return {
      textDocument: { uri },
      position: request.position,
      context: {
        triggerKind: completionTriggerKind(request.triggerKind),
        ...(typeof request.triggerCharacter === 'string' ? { triggerCharacter: request.triggerCharacter } : {}),
      },
    };
  }
  if (method === 'textDocument/signatureHelp') {
    return {
      textDocument: { uri },
      position: request.position,
      context: {
        triggerKind: completionTriggerKind(request.triggerKind),
        isRetrigger: request.triggerKind === 'incomplete',
        ...(typeof request.triggerCharacter === 'string' ? { triggerCharacter: request.triggerCharacter } : {}),
      },
    };
  }
  if (method === 'textDocument/references') {
    return { textDocument: { uri }, position: request.position, context: { includeDeclaration: true } };
  }
  if (method === 'textDocument/prepareCallHierarchy') {
    return { textDocument: { uri }, position: request.position };
  }
  if (method === 'textDocument/codeAction') {
    return {
      textDocument: { uri },
      range: request.range,
      context: {
        diagnostics: Array.isArray(request.diagnostics) ? request.diagnostics.map((diagnostic) => ({
          range: diagnostic.range,
          message: diagnostic.message,
          ...(diagnostic.code !== undefined ? { code: diagnostic.code } : {}),
          ...(diagnostic.source ? { source: diagnostic.source } : {}),
        })) : [],
      },
    };
  }
  if (method === 'textDocument/formatting') {
    return { textDocument: { uri }, options: request.formatting ?? { tabSize: 2, insertSpaces: true } };
  }
  if (method === 'textDocument/rangeFormatting') {
    return { textDocument: { uri }, range: request.range, options: request.formatting ?? { tabSize: 2, insertSpaces: true } };
  }
  if (method === 'textDocument/onTypeFormatting') {
    return {
      textDocument: { uri },
      position: request.position,
      ch: request.triggerCharacter ?? '',
      options: request.formatting ?? { tabSize: 2, insertSpaces: true },
    };
  }
  if (method === 'textDocument/semanticTokens/full') return { textDocument: { uri } };
  if (method === 'textDocument/semanticTokens/range') return { textDocument: { uri }, range: request.range };
  if (method === 'textDocument/inlayHint') return { textDocument: { uri }, range: request.range };
  if (method === 'textDocument/selectionRange') return { textDocument: { uri }, positions: request.positions ?? [] };
  if (method === 'textDocument/colorPresentation') {
    return { textDocument: { uri }, color: request.color, range: request.range };
  }
  if (method === 'workspace/executeCommand') {
    return {
      command: request.command,
      ...(Array.isArray(request.arguments) ? { arguments: request.arguments } : {}),
    };
  }
  return {
    ...(uri ? { textDocument: { uri } } : {}),
    ...(request.position ? { position: request.position } : {}),
    ...(request.range ? { range: request.range } : {}),
    ...(request.newName ? { newName: request.newName } : {}),
  };
};
