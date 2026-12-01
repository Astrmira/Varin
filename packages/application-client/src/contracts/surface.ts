export type RuntimePlatform = 'web' | 'desktop';

export interface RuntimeDescriptor {
  platform: RuntimePlatform;

  isDesktop: boolean;

  label?: string;
}

export interface Subscription {

  close: () => void;
}
