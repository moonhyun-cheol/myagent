import type { ModelRegistry } from './model-registry.js';
import type { UserOverrides } from '../config/user-overrides.js';
import { isProviderAllowedLocalOnly } from '../config/user-overrides.js';
import type { ProviderStore } from '../providers/provider-store.js';
import type { ResolvedModelRoute } from '../providers/types.js';
import { listRemoteModelsDetailed, type RemoteModelInfo } from '../providers/openai-compatible.js';
import type { ChatMode } from '../router/types.js';
import {
  modelReasoningCapability,
  type ModelReasoningCapability,
} from '../providers/reasoning-levels.js';
import {
  buildModeHints,
  curateRemoteModels,
  defaultCompanyModelIds,
  describeRemoteModels,
  isHardExcluded,
  loadCurateConfig,
  type CuratedModel,
  type ModeHint,
} from '../providers/remote-model-curate.js';
import type { VideoModelDef } from '../video/video-models.js';
import { declaredVideoContract, openRouterVideoModels } from '../video/video-models.js';
import { getOpenRouterMediaCatalog, openRouterMediaBase, openRouterMediaContract, refreshOpenRouterMediaCatalogs } from './openrouter-media-catalog.js';
import type { MediaOptionsContract } from '../media/media-options.js';
import { openRouterChatCapability, refreshOpenRouterChatCatalog } from './openrouter-chat-catalog.js';
import {
  hasModelPricing,
  listPremiumModelIds,
  modelCostTier,
  recordProviderPricing,
  resolveCostThresholds,
  type ModelCostTier,
} from './model-pricing.js';
import {
  canPersistRemoteModelContexts,
  hasRemoteModelContexts,
  usedContextLimitsFallback,
} from '../providers/model-context-limits.js';

export interface ModelPickerOption {
  value: string;
  label: string;
  kind: 'auto' | 'provider' | 'local';
  /** Credential boundary used by the workspace model selector. */
  access_mode: 'auto' | 'managed' | 'byok' | 'local';
  provider_id?: string;
  configured?: boolean;
  category?: string;
  reasoning_capability?: ModelReasoningCapability;
  chat_capability?: { tools?: boolean; input_modalities?: string[] };
  /** Price-based tier of the model this option sends (for `auto`: the model auto resolves to). */
  cost_tier?: ModelCostTier;
  /** Image/video option contract (panel controls, validation, price SKUs). */
  media_options?: MediaOptionsContract;
}

export interface ModelPickerPayload {
  local_only: boolean;
  default_provider_id: string | null;
  default_llm_id: string | null;
  options: ModelPickerOption[];
  remote_model_errors?: Record<string, string>;
  mode_hints?: Partial<Record<ChatMode, ModeHint>>;
  remote_models_total?: Record<string, number>;
  remote_models_shown?: Record<string, number>;
  /** Cost thresholds in USD per 1M tokens. */
  premium_input_usd_per_million?: number;
  premium_output_usd_per_million?: number;
  ultra_premium_input_usd_per_million?: number;
  ultra_premium_output_usd_per_million?: number;
  /** Every model id with known pricing at/above the threshold (any provider, incl. search-only models). */
  premium_model_ids?: string[];
  ultra_premium_model_ids?: string[];
  /** No price table yet and a one-time background `/models` fetch is running — UI may re-poll. */
  pricing_warming?: boolean;
  company_models?: {
    source: 'default' | 'personalized';
    selected: string[];
    defaults: string[];
    available: string[];
    /** Install-time featured set that drives the compact discovery view. */
    featured: string[];
    /** Newest remotely published models when the provider exposes publication time. */
    recent: string[];
    /** Model ids at/above the high-cost threshold (same rule as `premium_model_ids`). */
    premium?: string[];
    ultra_premium?: string[];
    /** Core video-catalog ids (organization gate passed). Search-only: never auto-listed in the picker. */
    video?: string[];
    image?: string[];
  };
}

export interface ResolveChatModelOptions {
  mode?: ChatMode;
  hasAttachments?: boolean;
}

const REMOTE_MODEL_CACHE_MS = 60_000;
const PRIMARY_BYOK_PROVIDER_IDS = new Set(['openai', 'anthropic', 'google']);
const remoteModelCache = new Map<
  string,
  { at: number; models: string[]; curated: CuratedModel[]; recent: string[] }
>();

/** Keep discovery compact and use provider publication metadata instead of model-name guesses. */
export function selectRecentRemoteModelIds(models: RemoteModelInfo[], limit = 12): string[] {
  const cfg = loadCurateConfig();
  return models
    .filter((model) => model.created_at != null)
    .filter((model) => !isHardExcluded(model.id, cfg))
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
    .slice(0, limit)
    .map((model) => model.id);
}

export function encodeProviderModelPick(providerId: string, modelId: string): string {
  return `provider:${providerId}@${encodeURIComponent(modelId)}`;
}

export function parseProviderPreference(
  preference: string,
): { providerId: string; modelId?: string } | null {
  if (!preference.startsWith('provider:')) return null;
  const rest = preference.slice('provider:'.length);
  const at = rest.indexOf('@');
  if (at === -1) return { providerId: rest };
  return {
    providerId: rest.slice(0, at),
    modelId: decodeURIComponent(rest.slice(at + 1)),
  };
}

function getCachedCurated(providerId: string): CuratedModel[] {
  return remoteModelCache.get(providerId)?.curated ?? [];
}

function getCachedRemote(providerId: string): { models: string[]; curated: CuratedModel[]; recent: string[]; error?: string } {
  const cached = remoteModelCache.get(providerId);
  return cached
    ? { models: cached.models, curated: cached.curated, recent: cached.recent }
    : { models: [], curated: [], recent: [] };
}

async function fetchRemoteModelsForProvider(
  providerStore: ProviderStore,
  providerId: string,
): Promise<{ models: string[]; curated: CuratedModel[]; recent: string[]; error?: string }> {
  const cached = remoteModelCache.get(providerId);
  if (cached && Date.now() - cached.at < REMOTE_MODEL_CACHE_MS) {
    return { models: cached.models, curated: cached.curated, recent: cached.recent };
  }
  const secret = providerStore.getSecret(providerId);
  const def = providerStore.getDefinition(providerId);
  if (!secret || !def?.custom) return { models: [], curated: [], recent: [] };
  const baseUrl = (secret.base_url || def.base_url).replace(/\/$/, '');
  if (!baseUrl || !secret.api_key) return { models: [], curated: [], recent: [] };
  try {
    const remoteModels = await listRemoteModelsDetailed(baseUrl, secret.api_key);
    recordProviderPricing(providerId, remoteModels);
    const models = remoteModels.map((model) => model.id);
    const recent = selectRecentRemoteModelIds(remoteModels);
    const curated = curateRemoteModels(models);
    // Empty lists can be transient — do not pin them for the full TTL.
    if (models.length > 0) {
      remoteModelCache.set(providerId, { at: Date.now(), models, curated, recent });
    } else {
      remoteModelCache.delete(providerId);
    }
    return { models, curated, recent };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    remoteModelCache.delete(providerId);
    return { models: [], curated: [], recent: [], error: msg };
  }
}

export function invalidateRemoteModelCache(providerId?: string): void {
  if (providerId) remoteModelCache.delete(providerId);
  else remoteModelCache.clear();
}

export async function buildModelPicker(
  registry: ModelRegistry,
  overrides: UserOverrides,
  providerStore: ProviderStore,
  opts?: {
    refreshRemote?: boolean;
    /** Core video catalog already filtered by organization access (empty = hidden). */
    videoModels?: VideoModelDef[];
    cqrRoot?: string;
  },
): Promise<ModelPickerPayload> {
  const doc = registry.load();
  const premiumThreshold = resolveCostThresholds(opts?.cqrRoot);
  const localOnly = overrides.local_only === true;
  const catalog = providerStore.listDefinitions();
  const configured = new Set(providerStore.getConfiguredIds());
  const defaultProvider = providerStore.getDefaultId();
  const optionCapabilities = (model: string, baseUrl?: string) => {
    const chat = openRouterChatCapability(baseUrl, model, opts?.cqrRoot);
    return {
      reasoning_capability: modelReasoningCapability(model, baseUrl, opts?.cqrRoot),
      ...(chat ? { chat_capability: { tools: chat.tools, input_modalities: chat.input_modalities } } : {}),
    };
  };

  const options: ModelPickerOption[] = [{
    value: 'auto',
    label: '기본 (자동)',
    kind: 'auto',
    access_mode: 'auto',
  }];
  const remoteModelErrors: Record<string, string> = {};
  const remoteModelsTotal: Record<string, number> = {};
  const remoteModelsShown: Record<string, number> = {};
  let modeHints: Partial<Record<ChatMode, ModeHint>> | undefined;
  const curateCfg = loadCurateConfig();
  const companyDefaults = defaultCompanyModelIds(curateCfg);
  const initialCompanySelection = overrides.company_model_ids?.length
    ? overrides.company_model_ids
    : companyDefaults;
  let companyModels: ModelPickerPayload['company_models'] = {
    source: overrides.company_model_ids?.length ? 'personalized' : 'default',
    selected: describeRemoteModels(initialCompanySelection, curateCfg).map((model) => model.id),
    defaults: companyDefaults,
    available: [],
    featured: companyDefaults,
    recent: [],
  };
  const matrixPickerOnly = curateCfg.matrix_only === true && !localOnly;

  if (!localOnly) {
    for (const def of catalog) {
      if (!configured.has(def.id)) continue;
      // Matrix-only still allows personal OpenAI-compatible endpoints the user registered.
      if (
        matrixPickerOnly
        && !def.custom
        && !def.user_defined
        && !PRIMARY_BYOK_PROVIDER_IDS.has(def.id)
      ) continue;
      const secret = providerStore.getSecret(def.id);
      if (def.custom) {
        const baseUrl = secret?.base_url || def.base_url;
        const openRouter = openRouterMediaBase(baseUrl);
        const mediaRoot = openRouter && !secret?.api_key?.startsWith('stub:') ? opts?.cqrRoot : undefined;
        // Cold UI boot uses the encrypted vault's saved model immediately. A live /models
        // request (up to several 20s candidate probes) only runs on explicit refresh.
        const [remote] = await Promise.all([
          // Exception: a Qwen-only key must re-learn its allowed models after a restart,
          // otherwise the picker falls back to the company defaults that key cannot call.
          opts?.refreshRemote || (openRouter && secret?.model_id?.startsWith('qwen/qwen4-') && !remoteModelCache.has(def.id))
            ? fetchRemoteModelsForProvider(providerStore, def.id) : getCachedRemote(def.id),
          // Cold reads still upgrade a missing/old-format snapshot (no-op when fresh), so the
          // first picker after an update does not ship option-less media contracts.
          mediaRoot ? refreshOpenRouterMediaCatalogs(mediaRoot, opts?.refreshRemote ? 'discovery' : 'cold') : undefined,
          !secret?.api_key?.startsWith('stub:') ? refreshOpenRouterChatCatalog(baseUrl, opts?.cqrRoot, opts?.refreshRemote) : undefined,
        ]);
        if (remote.error) remoteModelErrors[def.id] = remote.error;
        remoteModelsTotal[def.id] = remote.models.length;
        const restricted = openRouter && remote.models.length > 0 && remote.models.every(id =>
          id === 'qwen/qwen4-35b-a3b' || id === 'qwen/qwen4-max');
        const selectedIds = restricted ? remote.models : overrides.company_model_ids?.length
          ? overrides.company_model_ids
          : companyDefaults;
        const officialImages = mediaRoot ? getOpenRouterMediaCatalog(mediaRoot, 'images') ?? [] : [];
        const imageById = new Map(officialImages.map((m) => [m.id, m] as const));
        const allVideos = mediaRoot ? openRouterVideoModels(mediaRoot) : opts?.videoModels ?? [];
        const videoById = new Map((opts?.videoModels?.length ? allVideos : []).map((v) => [v.id, v] as const));
        const hiddenVideos = new Set(allVideos.filter((m) => !videoById.has(m.id)).map((m) => m.id));
        const selectedModels = describeRemoteModels(selectedIds, curateCfg).filter((m) => !hiddenVideos.has(m.id));
        remoteModelsShown[def.id] = selectedModels.length;
        modeHints = buildModeHints(def.id, selectedModels);
        // Video models are search-only in MY 모델 찾기: they join the searchable
        // catalog (when the org gate passed) but reach the picker only after the
        // user adds them to the MY Models selection, like any other model.
        const videoIds = [...videoById.keys()];
        const searchable = restricted ? remote.models : [...new Set([...remote.models, ...imageById.keys(), ...videoIds])].filter((id) => !hiddenVideos.has(id));
        const searchableIds = new Set(searchable);
        companyModels = {
          source: overrides.company_model_ids?.length ? 'personalized' : 'default',
          selected: selectedModels.map((model) => model.id),
          defaults: companyDefaults,
          available: searchable,
          featured: companyDefaults.filter((id) => searchableIds.has(id)),
          recent: remote.recent.filter((id) => !hiddenVideos.has(id)),
          ...(videoIds.length ? { video: videoIds } : {}),
          ...(imageById.size ? { image: [...imageById.keys()] } : {}),
        };

        for (const m of selectedModels) {
          const video = videoById.get(m.id);
          if (video) {
            options.push({
              value: encodeProviderModelPick(def.id, video.id),
              label: video.label,
              kind: 'provider',
              access_mode: 'managed',
              provider_id: def.id,
              configured: true,
              category: 'video',
              media_options: video.contract ?? declaredVideoContract(opts?.cqrRoot, def.id, video),
            });
            continue;
          }
          const image = imageById.get(m.id);
          options.push({
            value: encodeProviderModelPick(def.id, m.id),
            label: image ? `${image.name} · 이미지` : m.displayName,
            kind: 'provider',
            access_mode: def.id === 'openai' ? 'byok' : 'managed',
            provider_id: def.id,
            configured: true,
            category: image ? 'image' : m.category,
            ...(image ? { reasoning_capability: { supported_efforts: [], auto_behavior: 'omit', source: 'openrouter' } as const } : optionCapabilities(m.id, baseUrl)),
            ...(image ? { media_options: openRouterMediaContract(mediaRoot, image, 'image', def.id) } : {}),
            cost_tier: modelCostTier(def.id, m.id, premiumThreshold),
          });
        }

        // The workspace picker is the projection of the saved MY Models
        // selection. Do not append the provider connection's saved model_id:
        // that value controls `auto`, but it may have been deselected in MY Models.
        if (selectedModels.length === 0) {
          if (remote.error) {
            options.push({
              value: `provider:${def.id}`,
              label: `${def.name} · (모델 목록 실패)`,
              kind: 'provider',
              access_mode: def.id === 'openai' ? 'byok' : 'managed',
              provider_id: def.id,
              configured: true,
            });
          }
        }
        continue;
      }

      const model = secret?.model_id || def.default_model;
      if (!model) continue;
      options.push({
        value: `provider:${def.id}`,
        label: `${def.name} · ${model}`,
        kind: 'provider',
        access_mode: def.id === 'openai' ? 'byok' : 'managed',
        provider_id: def.id,
        configured: true,
        reasoning_capability: modelReasoningCapability(model),
      });
    }
  } else {
    for (const def of catalog) {
      if (!configured.has(def.id)) continue;
      if (!isProviderAllowedLocalOnly(def.id, catalog)) continue;
      const secret = providerStore.getSecret(def.id);
      const model = secret?.model_id || def.default_model;
      if (!model) continue;
      options.push({
        value: `provider:${def.id}`,
        label: `${def.name} · ${model}`,
        kind: 'provider',
        access_mode: def.id === 'openai' ? 'byok' : 'managed',
        provider_id: def.id,
        configured: true,
        reasoning_capability: modelReasoningCapability(model),
      });
    }
  }

  if (!matrixPickerOnly) {
    for (const m of doc.models.filter((x) => x.kind === 'llm')) {
      options.push({
        value: m.id,
        label: `[로컬] ${m.filename}`,
        kind: 'local',
        access_mode: 'local',
        reasoning_capability: modelReasoningCapability(m.id),
      });
    }
  }

  // `auto` carries the tier of the model it actually resolves to, so a premium
  // default never hides behind the "기본 (자동)" label.
  try {
    const autoRoute = resolveChatModel('auto', registry, overrides, providerStore);
    if (autoRoute.route.type === 'provider') {
      if (openRouterMediaBase(autoRoute.route.baseUrl)) {
        Object.assign(options[0], optionCapabilities(autoRoute.route.modelId, autoRoute.route.baseUrl));
      }
      options[0].cost_tier = modelCostTier(
        autoRoute.route.providerId,
        autoRoute.route.modelId,
        premiumThreshold,
      );
    }
  } catch {
    /* auto stays untiered */
  }
  const premiumModelIds = listPremiumModelIds(premiumThreshold);
  const ultraPremiumModelIds = listPremiumModelIds(premiumThreshold, true);
  if (companyModels) {
    companyModels.premium = premiumModelIds;
    companyModels.ultra_premium = ultraPremiumModelIds;
  }
  const pricingWarming = !localOnly && !opts?.refreshRemote && warmModelPricingIfMissing(providerStore);
  if (!localOnly && !opts?.refreshRemote) warmModelContextIfMissing(providerStore);

  return {
    local_only: localOnly,
    default_provider_id: defaultProvider,
    premium_input_usd_per_million: premiumThreshold.input,
    premium_output_usd_per_million: premiumThreshold.output,
    ultra_premium_input_usd_per_million: premiumThreshold.ultraInput,
    ultra_premium_output_usd_per_million: premiumThreshold.ultraOutput,
    premium_model_ids: premiumModelIds,
    ultra_premium_model_ids: ultraPremiumModelIds,
    ...(pricingWarming ? { pricing_warming: true } : {}),
    default_llm_id: doc.default_llm_id,
    options,
    remote_model_errors:
      Object.keys(remoteModelErrors).length > 0 ? remoteModelErrors : undefined,
    mode_hints: modeHints,
    remote_models_total:
      Object.keys(remoteModelsTotal).length > 0 ? remoteModelsTotal : undefined,
    remote_models_shown:
      Object.keys(remoteModelsShown).length > 0 ? remoteModelsShown : undefined,
    company_models: companyModels,
  };
}

function resolveAutoProviderModel(
  providerStore: ProviderStore,
  overrides: UserOverrides,
  opts?: ResolveChatModelOptions,
): ResolvedModelRoute | null {
  const defaultProvider = providerStore.getDefaultId();
  if (!defaultProvider) return null;

  const def = providerStore.getDefinition(defaultProvider);
  if (!def?.custom) {
    const secret = providerStore.getSecret(defaultProvider);
    const model = secret?.model_id || def?.default_model;
    const resolved = providerStore.resolveProvider(defaultProvider, model || undefined);
    if (!resolved) return null;
    return {
      display: `${resolved.def.name}/${resolved.modelId}`,
      route: {
        type: 'provider',
        providerId: defaultProvider,
        modelId: resolved.modelId,
        baseUrl: resolved.baseUrl,
      },
    };
  }

  // `auto` must not hide a product-owned model ranking. It follows the model
  // explicitly saved on the visible default provider connection. Scope and
  // mode-specific ranking stay available for explicit picker choices.
  const secret = providerStore.getSecret(defaultProvider);
  const model = secret?.model_id || def.default_model;
  const resolved = providerStore.resolveProvider(defaultProvider, model || undefined);
  if (!resolved) return null;
  return {
    display: `${resolved.def.name}/${resolved.modelId}`,
    route: {
      type: 'provider',
      providerId: defaultProvider,
      modelId: resolved.modelId,
      baseUrl: resolved.baseUrl,
    },
  };
}

let pricingWarm: Promise<void> | null = null;

export function isModelPricingWarming(): boolean {
  return pricingWarm !== null;
}

/**
 * One-time background price fetch when no price table exists yet (first boot after the
 * premium-tier feature, fresh install). Never blocks callers; once `data/model-pricing.json`
 * exists, prices refresh only on explicit picker refresh as before.
 */
export function warmModelPricingIfMissing(providerStore: ProviderStore): boolean {
  if (pricingWarm) return true;
  if (hasModelPricing()) return false;
  const hasCustom = providerStore.getConfiguredIds().some((id) => providerStore.getDefinition(id)?.custom === true);
  if (!hasCustom) return false;
  pricingWarm = warmRemoteModelCache(providerStore)
    .catch(() => undefined)
    .finally(() => {
      pricingWarm = null;
    });
  return true;
}

let contextWarmTried = false;

/**
 * One background /models fetch per process when no remote context window is known yet
 * (install upgraded from a build that did not persist them). Unseeded models otherwise run
 * at the 128k fallback until a manual refresh. Never blocks; a provider that publishes no
 * context_length is asked only once.
 */
export function warmModelContextIfMissing(providerStore: ProviderStore): boolean {
  if (contextWarmTried) return false;
  if (!canPersistRemoteModelContexts() || hasRemoteModelContexts()) return false;
  const hasCustom = providerStore.getConfiguredIds().some((id) => providerStore.getDefinition(id)?.custom === true);
  if (!hasCustom) return false;
  contextWarmTried = true;
  // The in-flight pricing warm-up is the same /models listing and records context windows too.
  if (pricingWarm) return false;
  void warmRemoteModelCache(providerStore).catch(() => undefined);
  return true;
}

const MODEL_CONTEXT_WARM_RETRY_MS = 10 * 60_000;
const modelContextWarmAttempts = new Map<string, number>();
const modelContextWarmInFlight = new Map<string, Promise<void>>();

/**
 * Background /models fetch for the model a turn is about to use when its context window is
 * still unknown (released after the persisted table was written, or the last listing failed).
 * Without this such a model stays at the 128k fallback until a manual refresh.
 *
 * Never blocks the turn: the first steps may still budget against 128k, and later steps pick
 * up the real window as soon as the listing lands (budgets are resolved per request).
 * Throttled per provider+model so a model the provider never describes is not asked every turn.
 */
export function warmModelContextForModel(
  providerStore: ProviderStore,
  providerId: string,
  modelId: string | null | undefined,
  now: number = Date.now(),
): boolean {
  const model = String(modelId ?? '').trim();
  if (!model || !usedContextLimitsFallback(model)) return false;
  if (providerStore.getDefinition(providerId)?.custom !== true) return false;
  const key = `${providerId}\n${model}`;
  const last = modelContextWarmAttempts.get(key);
  if (last !== undefined && now - last < MODEL_CONTEXT_WARM_RETRY_MS) return false;
  modelContextWarmAttempts.set(key, now);
  // An in-flight listing for this provider (or the all-provider pricing warm-up) already covers it.
  if (pricingWarm || modelContextWarmInFlight.has(providerId)) return true;
  const run = warmRemoteModelCache(providerStore, providerId)
    .catch(() => undefined)
    .finally(() => {
      modelContextWarmInFlight.delete(providerId);
    });
  modelContextWarmInFlight.set(providerId, run);
  return true;
}

/** Verify hook: forget per-model warm-up attempts. */
export function resetModelContextWarmForTest(): void {
  modelContextWarmAttempts.clear();
  modelContextWarmInFlight.clear();
}

export async function warmRemoteModelCache(
  providerStore: ProviderStore,
  providerId?: string,
): Promise<void> {
  const ids = providerId
    ? [providerId]
    : providerStore.getConfiguredIds().filter((id) => {
        const def = providerStore.getDefinition(id);
        return def?.custom === true;
      });
  await Promise.all(ids.map((id) => fetchRemoteModelsForProvider(providerStore, id)));
}

export async function resolveChatModelAsync(
  preference: string | undefined,
  registry: ModelRegistry,
  overrides: UserOverrides,
  providerStore: ProviderStore,
  opts?: ResolveChatModelOptions,
): Promise<ResolvedModelRoute> {
  const resolved = resolveChatModel(preference, registry, overrides, providerStore, opts);
  if (resolved.route.type === 'provider') {
    try {
      // Fire-and-forget: a turn must never wait on (or fail because of) the model listing.
      warmModelContextForModel(providerStore, resolved.route.providerId, resolved.route.modelId);
    } catch {
      /* context window lookup is best-effort */
    }
  }
  return resolved;
}

export function resolveChatModel(
  preference: string | undefined,
  registry: ModelRegistry,
  overrides: UserOverrides,
  providerStore: ProviderStore,
  opts?: ResolveChatModelOptions,
): ResolvedModelRoute {
  const doc = registry.load();
  const localOnly = overrides.local_only === true;
  const defaultLlm = doc.default_llm_id
    ? doc.models.find((m) => m.id === doc.default_llm_id)
    : null;
  const defaultProvider = providerStore.getDefaultId();

  const pickProvider = (providerId: string, modelOverride?: string): ResolvedModelRoute | null => {
    if (localOnly && !isProviderAllowedLocalOnly(providerId, providerStore.listDefinitions())) {
      return null;
    }
    const resolved = providerStore.resolveProvider(providerId, modelOverride);
    if (!resolved) return null;
    return {
      display: `${resolved.def.name}/${resolved.modelId}`,
      route: {
        type: 'provider',
        providerId,
        modelId: resolved.modelId,
        baseUrl: resolved.baseUrl,
      },
    };
  };

  const parsed = preference ? parseProviderPreference(preference) : null;
  if (parsed && preference !== 'auto') {
    const picked = pickProvider(parsed.providerId, parsed.modelId);
    if (picked) return picked;
  }

  if (preference && preference !== 'auto' && !preference.startsWith('provider:')) {
    const local = doc.models.find((m) => m.id === preference && m.kind === 'llm');
    if (local) {
      return {
        display: `local:${local.filename}`,
        route: { type: 'local', modelId: local.id, path: local.path, filename: local.filename },
      };
    }
  }

  if (preference === 'auto' || !preference) {
    if (overrides.default_model && overrides.default_model !== 'auto') {
      const ovrParsed = parseProviderPreference(overrides.default_model);
      if (ovrParsed) {
        const picked = pickProvider(ovrParsed.providerId, ovrParsed.modelId);
        if (picked) return picked;
      }
      if (overrides.default_model === 'cloud' && defaultProvider) {
        const picked = pickProvider(defaultProvider);
        if (picked) return picked;
      }
    }
    if (!localOnly) {
      const autoPicked = resolveAutoProviderModel(providerStore, overrides, opts);
      if (autoPicked) return autoPicked;

      if (defaultProvider) {
        const secret = providerStore.getSecret(defaultProvider);
        const def = providerStore.getDefinition(defaultProvider);
        const defaultModel = secret?.model_id || def?.default_model;
        const picked = pickProvider(defaultProvider, defaultModel || undefined);
        if (picked) return picked;
      }
    }
    if (defaultLlm) {
      return {
        display: `local:${defaultLlm.filename}`,
        route: {
          type: 'local',
          modelId: defaultLlm.id,
          path: defaultLlm.path,
          filename: defaultLlm.filename,
        },
      };
    }
    if (!localOnly) {
      const first = providerStore.getConfiguredIds()[0];
      if (first) {
        const picked = pickProvider(first);
        if (picked) return picked;
      }
    }
  }

  if (overrides.default_model && overrides.default_model !== 'auto') {
    const ovrParsed = parseProviderPreference(overrides.default_model);
    if (ovrParsed) {
      const picked = pickProvider(ovrParsed.providerId, ovrParsed.modelId);
      if (picked) return picked;
    }
    if (overrides.default_model === 'cloud' && defaultProvider) {
      const picked = pickProvider(defaultProvider);
      if (picked) return picked;
    }
  }

  return {
    display: 'none',
    route: {
      type: 'stub',
      reason: localOnly
        ? '로컬 모델 또는 API 키를 설정하세요.'
        : '모델 탭에서 API 키를 등록하거나 로컬 GGUF를 추가하세요.',
    },
  };
}
