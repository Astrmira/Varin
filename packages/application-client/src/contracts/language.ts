import type { VarinResourceReference } from './documents.js';
import type { Subscription } from './surface.js';
import type { JsonValue } from '@varin/extension-contract';

export type VarinLanguageProviderFeatures = {
  completionTriggerCharacters?: string[];
  signatureHelpTriggerCharacters?: string[];
  signatureHelpRetriggerCharacters?: string[];
  onTypeFormattingTriggerCharacters?: string[];
};

export type VarinLanguageProviderStatus =
  | { status: 'absent'; workspaceId: string; languageId: string; providerId?: string; generation?: number }
  | { status: 'starting'; workspaceId: string; languageId: string; providerId: string; generation: number }
  | { status: 'ready'; workspaceId: string; languageId: string; providerId: string; generation: number; features?: VarinLanguageProviderFeatures }
  | { status: 'degraded'; workspaceId: string; languageId: string; providerId: string; generation: number; message: string; features?: VarinLanguageProviderFeatures }
  | { status: 'failed'; workspaceId: string; languageId: string; providerId: string; generation: number; message: string };

export type VarinLanguagePosition = {
  line: number;
  character: number;
};

export type VarinLanguageRange = {
  start: VarinLanguagePosition;
  end: VarinLanguagePosition;
};

export type VarinLanguageCompletionItem = {
  label: string;
  kind?: number;
  detail?: string;
  insertText?: string;
  insertTextFormat?: 'plain' | 'snippet';
  documentation?: VarinLanguageMarkupContent;
  sortText?: string;
  filterText?: string;
  preselect?: boolean;
  deprecated?: boolean;
  commitCharacters?: string[];
  tags?: number[];
  textEdit?: VarinLanguageTextEdit | VarinLanguageInsertReplaceEdit;
  additionalTextEdits?: VarinLanguageTextEdit[];
  command?: VarinLanguageCommand;
  resolveToken?: string;
};

export type VarinLanguageLocation = {
  resource: VarinResourceReference;
  range: VarinLanguageRange;
};

export type VarinLanguageLocationLink = {
  resource: VarinResourceReference;
  targetRange: VarinLanguageRange;
  targetSelectionRange: VarinLanguageRange;
  originSelectionRange?: VarinLanguageRange;
};

export type VarinLanguageMarkupContent = {
  kind: 'plaintext' | 'markdown';
  value: string;
};

export type VarinLanguageCommand = {
  title: string;
  command: string;
  arguments?: JsonValue[];
};

export type VarinLanguageTextEdit = {
  range: VarinLanguageRange;
  newText: string;
  annotationId?: string;
};

export type VarinLanguageInsertReplaceEdit = {
  insert: VarinLanguageRange;
  replace: VarinLanguageRange;
  newText: string;
};

export type VarinLanguageHover = {
  contents: VarinLanguageMarkupContent[];
  range?: VarinLanguageRange;
};

export type VarinLanguageSignatureParameter = {
  label: string | [number, number];
  documentation?: VarinLanguageMarkupContent;
};

export type VarinLanguageSignatureInformation = {
  label: string;
  documentation?: VarinLanguageMarkupContent;
  parameters: VarinLanguageSignatureParameter[];
  activeParameter?: number;
};

export type VarinLanguageSignatureHelp = {
  signatures: VarinLanguageSignatureInformation[];
  activeSignature: number;
  activeParameter: number;
};

export type VarinLanguageSymbol = {
  name: string;
  kind: number;
  range: VarinLanguageRange;
  selectionRange?: VarinLanguageRange;
  detail?: string;
  containerName?: string;
  tags?: number[];
  resource?: VarinResourceReference;
  children?: VarinLanguageSymbol[];
};

export type VarinLanguageWorkspaceDocumentEdit = {
  kind: 'text';
  resource: VarinResourceReference;
  version: number | null;
  edits: VarinLanguageTextEdit[];
};

export type VarinLanguageWorkspaceResourceOperation =
  | { kind: 'create'; resource: VarinResourceReference; annotationId?: string; overwrite?: boolean; ignoreIfExists?: boolean }
  | { kind: 'rename'; from: VarinResourceReference; to: VarinResourceReference; annotationId?: string; overwrite?: boolean; ignoreIfExists?: boolean }
  | { kind: 'delete'; resource: VarinResourceReference; annotationId?: string; recursive?: boolean; ignoreIfNotExists?: boolean };

export type VarinLanguageWorkspaceEdit = {
  documentChanges: Array<VarinLanguageWorkspaceDocumentEdit | VarinLanguageWorkspaceResourceOperation>;
  changeAnnotations?: Record<string, { label: string; description?: string; needsConfirmation?: boolean }>;
};

export type VarinLanguageCodeAction = {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  diagnostics?: VarinLanguageDiagnostic[];
  disabledReason?: string;
  edit?: VarinLanguageWorkspaceEdit;
  command?: VarinLanguageCommand;
  resolveToken?: string;
};

export type VarinLanguageSemanticTokens = {
  data: number[];
  resultId?: string;
  legend: {
    tokenTypes: string[];
    tokenModifiers: string[];
  };
};

export type VarinLanguageInlayHintLabelPart = {
  value: string;
  tooltip?: VarinLanguageMarkupContent;
  location?: VarinLanguageLocation;
  command?: VarinLanguageCommand;
};

export type VarinLanguageInlayHint = {
  position: VarinLanguagePosition;
  label: string | VarinLanguageInlayHintLabelPart[];
  kind?: 'type' | 'parameter';
  tooltip?: VarinLanguageMarkupContent;
  textEdits?: VarinLanguageTextEdit[];
  paddingLeft?: boolean;
  paddingRight?: boolean;
  resolveToken?: string;
};

export type VarinLanguageDocumentHighlight = {
  range: VarinLanguageRange;
  kind?: 'text' | 'read' | 'write';
};

export type VarinLanguageFoldingRange = {
  startLine: number;
  endLine: number;
  startCharacter?: number;
  endCharacter?: number;
  kind?: 'comment' | 'imports' | 'region';
};

export type VarinLanguageSelectionRange = {
  range: VarinLanguageRange;
  parent?: VarinLanguageSelectionRange;
};

export type VarinLanguageDocumentLinkTarget =
  | { kind: 'resource'; resource: VarinResourceReference; range?: VarinLanguageRange }
  | { kind: 'uri'; uri: string };

export type VarinLanguageDocumentLink = {
  range: VarinLanguageRange;
  target?: VarinLanguageDocumentLinkTarget;
  tooltip?: string;
  resolveToken?: string;
};

export type VarinLanguageColor = { red: number; green: number; blue: number; alpha: number };

export type VarinLanguageColorInformation = {
  range: VarinLanguageRange;
  color: VarinLanguageColor;
};

export type VarinLanguageColorPresentation = {
  label: string;
  textEdit?: VarinLanguageTextEdit;
  additionalTextEdits?: VarinLanguageTextEdit[];
};

export type VarinLanguageFeatureResult<T> =
  | { status: 'ready'; documentVersion: number; providerId: string; generation: number; value: T }
  | { status: 'stale'; documentVersion: number; providerId?: string; generation?: number }
  | { status: 'absent'; workspaceId?: string; languageId?: string }
  | {
      status: 'failed';
      message: string;
      reason?: 'provider-failed' | 'request-failed' | 'unsupported' | 'untrusted';
      providerId?: string;
      generation?: number;
    };

export interface VarinLanguageCommandRequest {
  resource: VarinResourceReference;
  languageId: string;
  /** Omit after a code action removed its document; workspace commands still bind provider/generation. */
  documentVersion?: number;
  providerId: string;
  generation: number;
  command: string;
  arguments?: JsonValue[];
}

export interface VarinLanguageDocumentSyncRequest {
  resource: VarinResourceReference;
  languageId: string;
  documentVersion: number;
  reason: 'open' | 'change' | 'save' | 'close';
  content?: string;
  changes?: Array<{ from: number; to: number; insert: string }>;
}

export type VarinLanguageDocumentSyncResult =
  | { status: 'synced'; documentVersion: number; providerId: string; generation: number }
  | { status: 'absent' }
  | { status: 'stale'; documentVersion: number }
  | { status: 'failed'; message: string };

export type VarinLanguageDiagnostic = {
  resource: VarinResourceReference;
  documentVersion: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  range: VarinLanguageRange;
  code?: string | number;
  source?: string;
  tags?: number[];
  relatedInformation?: Array<{ location: VarinLanguageLocation; message: string }>;
  providerId?: string;
  generation?: number;
};

export type VarinLanguageServiceEvent =
  | { kind: 'status'; snapshot: VarinLanguageProviderStatus }
  | {
      kind: 'diagnostics';
      workspaceId: string;
      languageId: string;
      resourceId: string;
      providerId: string;
      generation: number;
      items: VarinLanguageDiagnostic[];
    };

export interface VarinLanguageFeatureRequest {
  resource: VarinResourceReference;
  languageId: string;
  documentVersion: number;
  position?: VarinLanguagePosition;
  range?: VarinLanguageRange;
  newName?: string;
  query?: string;
  triggerCharacter?: string;
  triggerKind?: 'invoked' | 'triggerCharacter' | 'incomplete';
  resolveToken?: string;
  positions?: VarinLanguagePosition[];
  previousResultId?: string;
  color?: VarinLanguageColor;
  diagnostics?: VarinLanguageDiagnostic[];
  formatting?: {
    tabSize: number;
    insertSpaces: boolean;
    trimTrailingWhitespace?: boolean;
    insertFinalNewline?: boolean;
    trimFinalNewlines?: boolean;
  };
}

export interface LanguageServicesAPI {
  getStatus(workspaceId: string, languageId: string): Promise<VarinLanguageProviderStatus>;
  subscribe(
    workspaceId: string,
    listener: (event: VarinLanguageServiceEvent) => void,
    options?: { signal?: AbortSignal },
  ): Subscription;
  syncDocument(request: VarinLanguageDocumentSyncRequest): Promise<VarinLanguageDocumentSyncResult>;
  completion(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageCompletionItem[]>>;
  completionResolve(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageCompletionItem>>;
  hover(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageHover | null>>;
  signatureHelp(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageSignatureHelp | null>>;
  definition(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageLocationLink[]>>;
  references(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageLocation[]>>;
  documentSymbols(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageSymbol[]>>;
  workspaceSymbols(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageSymbol[]>>;
  rename(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageWorkspaceEdit | null>>;
  codeActions(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageCodeAction[]>>;
  codeActionResolve(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageCodeAction>>;
  executeCommand(request: VarinLanguageCommandRequest): Promise<VarinLanguageFeatureResult<JsonValue | null>>;
  documentFormatting(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageTextEdit[]>>;
  documentRangeFormatting(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageTextEdit[]>>;
  onTypeFormatting(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageTextEdit[]>>;
  semanticTokens(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageSemanticTokens | null>>;
  inlayHints(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageInlayHint[]>>;
  inlayHintResolve(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageInlayHint>>;
  documentHighlights(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageDocumentHighlight[]>>;
  foldingRanges(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageFoldingRange[]>>;
  selectionRanges(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageSelectionRange[]>>;
  documentLinks(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageDocumentLink[]>>;
  documentLinkResolve(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageDocumentLink>>;
  documentColors(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageColorInformation[]>>;
  colorPresentations(request: VarinLanguageFeatureRequest): Promise<VarinLanguageFeatureResult<VarinLanguageColorPresentation[]>>;
  restart(workspaceId: string, languageId: string): Promise<VarinLanguageProviderStatus>;
  disposeWorkspace(workspaceId: string): Promise<void>;
}

export type StructureGrammarStatus =
  | 'bundled'
  | 'installed'
  | 'available'
  | 'absent'
  | 'user-unverified'
  /** The installed-grammar index could not be read, so this is not "absent". */
  | 'unknown';

export interface LanguageSupportCapabilities {
  outline: boolean;
  classifyHits: boolean;
  literalCalls: boolean;
  imports: boolean;
}

export interface LanguageSupportPackInfo {
  abi: number;
  bytes: number;
  packageName: string;
  version: string;
  /**
   * The pack ships a query that was compiled against its grammar at publish
   * time. When false, installing it adds a parser and no outline, so callers
   * must say that before the user installs rather than after.
   */
  providesOutline: boolean;
}

export interface LanguageSupportLanguageRow {
  languageId: string;
  grammarStatus: StructureGrammarStatus;
  capabilities: LanguageSupportCapabilities;
  fileCount: number;
  wanted: boolean;
  pack?: LanguageSupportPackInfo;
  server?: LanguageSupportServerInfo;
}

/** Availability of the program, independent of a currently running LSP session. */
export interface LanguageSupportServerInfo {
  /** Pinned artifact for the platform that runs the language server. */
  archiveUrl?: string;
  status: 'bundled' | 'available' | 'preparing' | 'installed' | 'failed' | 'needs-runtime' | 'unsupported';
  name?: string;
  message?: string;
}

/**
 * `unreadable` means the installed-grammar index could not be read, so the
 * grammar columns are unknown rather than empty. Callers must not render an
 * unreadable store as "nothing installed".
 */
export type LanguageSupportStoreStatus = 'ready' | 'unreadable';

export interface LanguageSupportStatus {
  workspaceId: string;
  languages: LanguageSupportLanguageRow[];
  partial: boolean;
  scannedFiles: number;
  fileLimit: number;
  grammarStore: LanguageSupportStoreStatus;
}

export type LanguageSupportFailureReason =
  | 'failed'
  | 'unsupported'
  | 'cancelled'
  | 'integrity'
  | 'abi'
  | 'store-unreadable'
  | 'absent';

export type LanguageSupportInstallResult =
  | { status: 'ready'; languageId: string; grammarStatus: StructureGrammarStatus }
  | { status: 'failed'; languageId: string; message: string; reason: LanguageSupportFailureReason }
  | { status: 'cancelled'; languageId: string };

export interface LanguageSupportAPI {
  getStatus(request: { workspaceId: string }): Promise<LanguageSupportStatus>;
  prepareServer(request: { workspaceId: string; languageId: string; archive?: Blob }): Promise<LanguageSupportServerInfo>;
  cancelServerPreparation(request: { workspaceId: string; languageId: string }): Promise<void>;
  install(request: { languageId: string }): Promise<LanguageSupportInstallResult>;
  cancelInstall(request: { languageId: string }): Promise<LanguageSupportInstallResult>;
  importUserGrammar(request: { languageId: string; path: string }): Promise<LanguageSupportInstallResult>;
}
