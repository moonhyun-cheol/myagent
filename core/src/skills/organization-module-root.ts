import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadDeployDefaults } from '../config/deploy-defaults.js';

export function resolveOrganizationModuleRoot(cqrRoot: string): string | null {
  const env = process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT?.trim();
  if (env && existsSync(env)) return path.resolve(env);

  const bundled = path.join(cqrRoot, 'modules', 'organization');
  if (existsSync(bundled)) return path.resolve(bundled);

  const deploy = loadDeployDefaults(cqrRoot);
  const configured = deploy.organization_module_root?.trim();
  if (configured && existsSync(configured)) return path.resolve(configured);

  return null;
}

/** Parsed module.json of the installed organization module, or undefined. */
export function readOrganizationModuleJson(cqrRoot: string): Record<string, unknown> | undefined {
  const root = resolveOrganizationModuleRoot(cqrRoot);
  if (!root) return undefined;
  const moduleJsonPath = path.join(root, 'module.json');
  if (!existsSync(moduleJsonPath)) return undefined;
  try {
    const doc = JSON.parse(readFileSync(moduleJsonPath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readOrganizationModuleUrl(cqrRoot: string, key: string): string | undefined {
  const value = readOrganizationModuleJson(cqrRoot)?.[key];
  const url = typeof value === 'string' ? value.trim() : '';
  return url || undefined;
}

export function resolveOrganizationBrandManualUrl(cqrRoot: string): string | undefined {
  return readOrganizationModuleUrl(cqrRoot, 'brand_manual_url');
}

