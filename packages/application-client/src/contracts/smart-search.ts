export type SmartSearchConfigValueSource = 'default' | 'environment' | 'config_file';

export interface SmartSearchConfigValue {
  key: string;
  isSet: boolean;
  value?: string;
  maskedValue?: string;
  secret: boolean;
  source: SmartSearchConfigValueSource;
  editable: boolean;
}

export interface SmartSearchPathInfo {
  ok?: boolean;
  binary?: string;
  config_file?: string;
  config_dir?: string;
  config_dir_source?: string;
  error?: string;
}

export interface SmartSearchConfigResponse {
  ok: boolean;
  path?: SmartSearchPathInfo;
  values: Record<string, SmartSearchConfigValue>;
}

export interface SmartSearchConfigPatch {
  set?: Record<string, string>;
  unset?: string[];
}

export interface SmartSearchStatusResponse {
  ok: boolean;
  available: boolean;
  binary: string;
  version?: string;
  path?: SmartSearchPathInfo;
  error?: string;
}

export interface SmartSearchDoctorResponse {
  ok: boolean;
  exitCode?: number | null;
  signal?: string | null;
  result?: unknown;
  stderr?: string;
}

export interface SmartSearchAPI {
  status(): Promise<SmartSearchStatusResponse>;
  loadConfig(): Promise<SmartSearchConfigResponse>;
  saveConfig(patch: SmartSearchConfigPatch): Promise<SmartSearchConfigResponse>;
  doctor(): Promise<SmartSearchDoctorResponse>;
}
