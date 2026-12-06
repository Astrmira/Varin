const packagedClientOrigins = new Set(['varin-ui://app', 'capacitor://localhost', 'https://localhost']);

export function isPackagedClientOrigin(origin: unknown): origin is string {
  return typeof origin === 'string' && packagedClientOrigins.has(origin);
}
