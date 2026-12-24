export interface ScultaStatus {
  available: boolean;
  mode: 'native' | 'npx' | 'bundled' | 'missing';
  issue?: 'files' | 'blocked' | 'version' | 'runtime' | 'storage';
  binaryPath?: string;
  version?: string;
  npxAvailable: boolean;
  hint?: string;
}

export interface ScultaPreset {
  id: string;
  name: string;
  nameEn: string;
  category: 'scene' | 'prop' | 'architecture';
  description: string;
  unit?: 'm' | 'mm';
  code: string;
}
