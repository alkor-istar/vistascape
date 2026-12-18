export const TEMPLATE_HOST: string;
export const TEMPLATE_PACKAGE: string;
export const DEFAULT_KEYSTORE: string;
export const DEFAULT_ALIAS: string;
export function validatePackageId(value: string): string;
export function validateHost(value: string): string;
export function normalizeSha256(value: string): string;
export function buildTwaManifest(options: {
  host: string;
  packageId: string;
  keystore?: string;
  alias?: string;
  appVersionCode?: number;
  appVersionName?: string;
}): Record<string, unknown> & { shareTarget: { action: string }; host: string; packageId: string };
export function buildTemplateManifest(): Record<string, unknown>;
export function buildAssetLinks(options: { packageId: string; sha256: string[] }): Array<{
  relation: string[];
  target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] };
}>;
export function toJson(value: unknown): string;
