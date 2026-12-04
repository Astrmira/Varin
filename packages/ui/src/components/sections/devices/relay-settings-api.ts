import type { OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { runtimeFetch } from '@varin/application-client';

export async function relaySettingsRequest<T>(path: string, body?: object, method = body ? 'POST' : 'GET', signal?: AbortSignal) {
  const response = await runtimeFetch('/api/varin/relay/' + path, { method, ...(signal && { signal }),
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result as T;
}

type Report = { state: string; refusal?: 'access_code' | 'busy' | 'protocol' | 'unreachable'; lastRegisteredAt?: string };
type Probe = { url: string; region: string; status: Report; stun?: boolean };
export type RelayEntry = { id: string; address: string; name?: string; region?: string; preferredRegion?: string; regions: string[]; enabled: boolean;
  locked?: boolean; official?: boolean; directory?: boolean; registered: number; reports: Report[]; probe?: Probe[];
  hasAccessCode: boolean; lastRegisteredAt?: string; error?: string };
export type RelaySettingsStatus = { editable: boolean; revision: string; entries: RelayEntry[]; official: boolean; enabled: boolean; relayAvailable: boolean; officialRelayStatus?: OfficialRelayStatus };
