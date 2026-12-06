import { HarnessServiceError } from '../service-error.js';
import type { InvocationFileSource } from './model-work-locations.js';

/** These fixtures exercise the caller with an already selected source. */
export const fixtureFileSource: InvocationFileSource = async ({ originalSource }) => {
  if (!originalSource) throw new HarnessServiceError('unavailable', 'The fixture has no selected file source');
  return originalSource;
};
