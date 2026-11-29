import { createContext, useContext } from 'react';
import type { InitialResourceFile } from '@/components/views/ResourceFilesView';

export type MobileDocumentLink = { directory: string; path: string; line?: number | undefined; column?: number | undefined; resource?: InitialResourceFile };
export interface MobilePageActions {
  showDetails(open: boolean): void;
  openDocument(link: MobileDocumentLink): void;
}
export const MobilePageContext = createContext<MobilePageActions | null>(null);
export const useMobilePages = () => useContext(MobilePageContext);
