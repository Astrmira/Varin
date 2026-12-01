import { getHostSessionResource } from '@varin/application-client';
import { MonacoLanguageBridge } from './language-bridge';
import type { FileEditorModelRegistry } from './model-registry';
import type { MonacoRuntime } from './runtime';

const monacoLanguageBridge = Symbol('Monaco language bridge');
const currentBridge = () => getHostSessionResource(monacoLanguageBridge, signal => {
  const state: { bridge?: MonacoLanguageBridge; models?: FileEditorModelRegistry; monaco?: MonacoRuntime } = {};
  signal.addEventListener('abort', () => {
    state.bridge?.dispose();
    state.bridge = state.models = state.monaco = undefined;
  }, { once: true });
  return state;
});

export const getMonacoLanguageBridge = (
  monaco: MonacoRuntime,
  models: FileEditorModelRegistry,
): MonacoLanguageBridge => {
  const state = currentBridge();
  if (state.bridge && state.monaco === monaco && state.models === models) return state.bridge;
  state.bridge?.dispose();
  state.monaco = monaco;
  state.models = models;
  return state.bridge = new MonacoLanguageBridge({ monaco, modelRegistry: models });
};
