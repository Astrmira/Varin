import React from 'react';

/** Lets the URL router offer Back to an open mobile settings page first. */
export type MobileSettingsStepBack = (restoreVisit: () => void) => boolean;
export const MobileSettingsBackContext = React.createContext<React.RefObject<MobileSettingsStepBack | null> | null>(null);
