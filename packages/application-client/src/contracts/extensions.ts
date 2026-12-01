import type {
  JsonValue,
  VarinApplicationSurface,
  VarinExtensionActualState,
  VarinExtensionAssetPayload,
  VarinExtensionAssetRequest,
  VarinExtensionCandidateCapabilityReviewRequest,
  VarinExtensionCandidatePreparationResult,
  VarinExtensionCandidatePublicationRequest,
  VarinExtensionCandidateSelectionRequest,
  VarinExtensionCapabilityReviewRequest,
  VarinExtensionCatalogAvailability,
  VarinExtensionCatalogSnapshot,
  VarinExtensionHostStateSnapshot,
  VarinExtensionHostStateWaitRequest,
  VarinExtensionLocalSourceReloadRequest,
  VarinExtensionLocalSourceReloadResult,
  VarinExtensionManagedEntrypointPayload,
  VarinExtensionManagedEntrypointRequest,
  VarinExtensionPackageInstallRequest,
  VarinExtensionRemoveRequest,
  VarinExtensionRestartHandoffRequest,
  VarinExtensionRestartRecoveryRequest,
  VarinExtensionServiceInvocationRequest,
  VarinExtensionServiceRoutingRuleRemoveRequest,
  VarinExtensionServiceRoutingRuleUpdateRequest,
  VarinExtensionServiceRoutingSnapshot,
  VarinRuntimeContractRequest,
  VarinRuntimeContractResult,
  VarinSurfaceServiceLeaseEvent,
  VarinSurfaceServiceLeaseRequest,
  VarinWorkbenchLayoutUpdateRequest,
  VarinWorkbenchProfileApplyRequest,
  VarinWorkbenchProfileRemoveRequest,
  VarinWorkbenchProfileSelectionRequest,
  VarinWorkbenchProfileSnapshot,
  VarinWorkbenchProfileUpsertRequest,
} from '@varin/extension-contract';

/** User-selected presentation context. The Host resolves directory identity and trust.
 * Run identity and service-routing overrides are deliberately not client inputs. */
export interface RuntimeContractContext {
  directory?: string;
  surface?: VarinApplicationSurface;
}

export interface ExtensionsAPI {
  pluginCenter?: import('../plugin-center.js').PluginCenterAPI;
  queryContracts(request: VarinRuntimeContractRequest, context?: RuntimeContractContext, signal?: AbortSignal): Promise<VarinRuntimeContractResult>;
  activateExtension(extensionId: string): Promise<void>;
  catalog(): Promise<VarinExtensionCatalogAvailability>;
  discardPreparedCandidate(extensionId: string, candidateIntegrity: string): Promise<void>;
  discardCandidate(request: VarinExtensionCandidateSelectionRequest): Promise<VarinExtensionCatalogSnapshot>;
  hostState(): Promise<VarinExtensionHostStateSnapshot>;
  install(request: VarinExtensionPackageInstallRequest): Promise<VarinExtensionCatalogSnapshot>;
  invokeService(request: VarinExtensionServiceInvocationRequest, signal?: AbortSignal): Promise<JsonValue>;
  /** One authenticated stream owns one exact composition until abort/disconnect/revocation. */
  watchServiceLease(request: VarinSurfaceServiceLeaseRequest, onEvent: (event: VarinSurfaceServiceLeaseEvent) => void, signal: AbortSignal): Promise<void>;
  prepareCandidate(extensionId: string, candidateIntegrity: string, signal?: AbortSignal): Promise<VarinExtensionCandidatePreparationResult>;
  requestCandidateApplication(request: VarinExtensionCandidateSelectionRequest): Promise<VarinExtensionCatalogSnapshot>;
  requestRestartHandoff(request: VarinExtensionRestartHandoffRequest): Promise<VarinExtensionCatalogSnapshot>;
  recoverRestartHandoff(request: VarinExtensionRestartRecoveryRequest): Promise<VarinExtensionCatalogSnapshot>;
  readAsset(request: VarinExtensionAssetRequest): Promise<VarinExtensionAssetPayload>;
  readManagedEntrypoint(request: VarinExtensionManagedEntrypointRequest): Promise<VarinExtensionManagedEntrypointPayload>;
  reloadLocalSource(request: VarinExtensionLocalSourceReloadRequest): Promise<VarinExtensionLocalSourceReloadResult>;
  reportActualState(extensionId: string, state: VarinExtensionActualState): Promise<void>;
  reviewCapabilities(request: VarinExtensionCapabilityReviewRequest): Promise<VarinExtensionCatalogSnapshot>;
  reviewCandidateCapabilities(request: VarinExtensionCandidateCapabilityReviewRequest): Promise<VarinExtensionCatalogSnapshot>;
  selectCandidate(request: VarinExtensionCandidatePublicationRequest, signal?: AbortSignal): Promise<VarinExtensionCatalogSnapshot>;
  setEnabled(extensionId: string, enabled: boolean, expectedRevision: number): Promise<VarinExtensionCatalogSnapshot>;
  upsertServiceRoutingRule(request: VarinExtensionServiceRoutingRuleUpdateRequest): Promise<VarinExtensionServiceRoutingSnapshot>;
  removeServiceRoutingRule(request: VarinExtensionServiceRoutingRuleRemoveRequest): Promise<VarinExtensionServiceRoutingSnapshot>;
  removeExtension(request: VarinExtensionRemoveRequest): Promise<VarinExtensionCatalogSnapshot>;
  updateWorkbenchLayout(request: VarinWorkbenchLayoutUpdateRequest): Promise<VarinWorkbenchProfileSnapshot>;
  selectWorkbenchProfile(request: VarinWorkbenchProfileSelectionRequest): Promise<VarinWorkbenchProfileSnapshot>;
  upsertWorkbenchProfile(request: VarinWorkbenchProfileUpsertRequest): Promise<VarinWorkbenchProfileSnapshot>;
  removeWorkbenchProfile(request: VarinWorkbenchProfileRemoveRequest): Promise<VarinWorkbenchProfileSnapshot>;
  applyWorkbenchProfile(request: VarinWorkbenchProfileApplyRequest): Promise<VarinExtensionCatalogSnapshot>;
  waitForHostState(request: VarinExtensionHostStateWaitRequest, signal?: AbortSignal): Promise<VarinExtensionHostStateSnapshot>;
}
