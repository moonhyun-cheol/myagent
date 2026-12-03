import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInstalledOrganizationModule } from '../updates/organization-module-installer.js';
import { getOpenRouterMediaCatalog, openRouterMediaContract, type OpenRouterMediaModel } from '../models/openrouter-media-catalog.js';
import {
  finalizeContract,
  findDeclaredMediaModel,
  loadMediaOptionsConfig,
  type MediaOptionsContract,
  type MediaOptionValues,
} from '../media/media-options.js';

/**
 * Core-owned video generation catalog. The organization module does not list
 * models; it only decides access (installed module ⇒ organization user).
 */
export interface VideoModelDef {
  id: string;
  label: string;
  /** Legacy fixed values for gateways without a published contract (video-models.json). */
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
  generate_audio?: boolean;
  /** Option contract used for the panel, validation and the request body. */
  contract?: MediaOptionsContract;
}

interface VideoModelCatalog {
  version: number;
  models: VideoModelDef[];
}

let cached: VideoModelCatalog | null = null;

function catalogPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', '..', 'config', 'defaults', 'video-models.json'),
    path.join(here, '..', 'config', 'defaults', 'video-models.json'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

function sanitizeModel(raw: unknown): VideoModelDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === 'string' ? m.id.trim() : '';
  if (!id || !id.includes('/')) return null;
  return {
    id,
    label: typeof m.label === 'string' && m.label.trim() ? m.label.trim() : id,
    duration: typeof m.duration === 'number' && m.duration > 0 ? m.duration : 4,
    resolution: typeof m.resolution === 'string' && m.resolution ? m.resolution : '720p',
    aspect_ratio: typeof m.aspect_ratio === 'string' && m.aspect_ratio ? m.aspect_ratio : '16:9',
    generate_audio: m.generate_audio === true,
  };
}

export function loadVideoModelCatalog(force = false): VideoModelCatalog {
  if (cached && !force) return cached;
  try {
    const doc = JSON.parse(readFileSync(catalogPath(), 'utf8')) as { version?: number; models?: unknown[] };
    const models = (Array.isArray(doc.models) ? doc.models : [])
      .map(sanitizeModel)
      .filter((m): m is VideoModelDef => m !== null);
    cached = { version: typeof doc.version === 'number' ? doc.version : 1, models };
  } catch {
    cached = { version: 0, models: [] };
  }
  return cached;
}

function legacyValues(def: VideoModelDef | null | undefined): MediaOptionValues {
  if (!def) return {};
  return Object.fromEntries(Object.entries({
    duration: def.duration, resolution: def.resolution, aspect_ratio: def.aspect_ratio, generate_audio: def.generate_audio,
  }).filter(([, v]) => v !== undefined)) as MediaOptionValues;
}

function openRouterVideoModel(root: string, row: OpenRouterMediaModel): VideoModelDef {
  const legacy = findVideoModel(row.id);
  const contract = openRouterMediaContract(root, row, 'video');
  // A shipped legacy entry's fixed values act as that model's starting values, but only where
  // the official contract accepts them (mute only where silent pricing exists).
  const values = legacyValues(legacy);
  if (values.generate_audio === false && !row.hasSilentPricing) delete values.generate_audio;
  const merged = Object.keys(values).length
    ? finalizeContract({ ...contract, defaults: { ...contract.defaults, ...values } }, loadMediaOptionsConfig(root))
    : contract;
  return { id: row.id, label: legacy?.label ?? row.name, contract: merged };
}

/** Contract for a gateway without an official catalog: data declaration, else the legacy fixed values. */
export function declaredVideoContract(root: string | undefined, providerId: string | undefined, def: VideoModelDef): MediaOptionsContract {
  const config = loadMediaOptionsConfig(root);
  const declared = findDeclaredMediaModel(config, providerId, def.id, 'video');
  if (declared?.options?.length) {
    return finalizeContract({ kind: 'video', source: 'declared', options: declared.options }, config, declared.defaults);
  }
  const values = legacyValues(def);
  const options = Object.entries(values).map(([name, v]) => (typeof v === 'boolean'
    ? { name, type: 'boolean' as const }
    : { name, type: 'enum' as const, values: [v] }));
  return finalizeContract({ kind: 'video', source: 'declared', options, defaults: values }, config, declared?.defaults);
}

/** Gateway video model declared only in data/config/media-options.json (no code or catalog entry). */
export function findDeclaredVideoModel(root: string | undefined, providerId: string | undefined, modelId: string | undefined | null): VideoModelDef | null {
  const id = modelId?.trim();
  if (!id) return null;
  const declared = findDeclaredMediaModel(loadMediaOptionsConfig(root), providerId, id, 'video');
  if (!declared) return null;
  const def: VideoModelDef = { id, label: declared.label ?? id };
  return { ...def, contract: declaredVideoContract(root, providerId, def) };
}

/** Legacy compatibility for other gateways and a missing official snapshot. */
export function findVideoModel(modelId: string | undefined | null): VideoModelDef | null {
  const id = modelId?.trim();
  if (!id) return null;
  return loadVideoModelCatalog().models.find((m) => m.id === id) ?? null;
}

export function openRouterVideoModels(root: string): VideoModelDef[] {
  return getOpenRouterMediaCatalog(root, 'videos')?.map((row) => openRouterVideoModel(root, row)) ?? loadVideoModelCatalog().models;
}

/** Organization users = an organization module is installed (signed-pack install path). */
export function hasOrganizationVideoAccess(cqrRoot: string): boolean {
  return readInstalledOrganizationModule(cqrRoot) !== null;
}

export function availableVideoModels(cqrRoot: string): VideoModelDef[] {
  return hasOrganizationVideoAccess(cqrRoot) ? loadVideoModelCatalog().models : [];
}
