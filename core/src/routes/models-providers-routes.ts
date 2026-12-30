// Route group: /models/*, /providers/*, /config/ui-state.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { saveUserOverrides, isProviderAllowedLocalOnly } from '../config/user-overrides.js';
import {
  applyUiStatePatch,
  loadUiState,
  uiStatePath,
  UiStateError,
  validateUiStatePatch,
} from '../config/ui-state-store.js';
import type { ModelKind } from '../models/types.js';
import { buildModelPicker, invalidateRemoteModelCache } from '../models/model-picker.js';
import {
  testConnection,
  testNativeToolConnection,
  listRemoteModels,
} from '../providers/openai-compatible.js';
import { curateRemoteModels, resolveDefaultOwuiModel } from '../providers/remote-model-curate.js';
import { ProviderError } from '../providers/types.js';
import {
  requiresNativeTools,
  selectWireApiAtConfiguration,
  wireApiLabel,
} from '../providers/provider-wire-api.js';
import { quickVerifyGguf, deepVerifyWithServer } from '../inference/llama-backend.js';
import { sendJson, readBody } from '../http/json.js';
import { availableVideoModels } from '../video/video-models.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleModelProviderRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, userConfigPath, license, getOverrides, modelRegistry, modelUpload, providerStore, llamaBinary } = rc.ctx;

  if (method === 'GET' && url.pathname === '/models/picker') {
    const payload = await buildModelPicker(modelRegistry, getOverrides(), providerStore, {
      refreshRemote: url.searchParams.get('refresh') === '1',
      videoModels: availableVideoModels(cqrRoot),
      cqrRoot,
    });
    return sendJson(res, 200, payload);
  }

  // WebView preferences mirrored to data/ so a changed API port (new localStorage origin)
  // does not reset pins, the active chat, or app preferences.
  if (method === 'GET' && url.pathname === '/config/ui-state') {
    const doc = loadUiState(uiStatePath(userConfigPath));
    return sendJson(res, 200, { entries: doc.entries, removed: doc.removed, updated_at: doc.updated_at ?? null });
  }

  if (method === 'PUT' && url.pathname === '/config/ui-state') {
    let patch;
    try {
      patch = validateUiStatePatch(JSON.parse(await readBody(req)));
    } catch (err) {
      if (err instanceof UiStateError) return sendJson(res, 400, { error: err.code, message: err.message });
      return sendJson(res, 400, { error: 'UI_STATE_BODY_INVALID', message: 'JSON body required.' });
    }
    const doc = applyUiStatePatch(uiStatePath(userConfigPath), patch, cqrRoot);
    return sendJson(res, 200, { ok: true, updated_at: doc.updated_at ?? null });
  }

  if (method === 'PUT' && url.pathname === '/models/company-selection') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { model_ids?: unknown; reset?: boolean };
    if (body.reset === true) {
      const next = saveUserOverrides(userConfigPath, { company_model_ids: undefined }, cqrRoot);
      return sendJson(res, 200, { ok: true, company_model_ids: next.company_model_ids ?? null });
    }
    if (!Array.isArray(body.model_ids)) {
      return sendJson(res, 400, { error: 'MODEL_IDS_REQUIRED', message: 'MY 모델 목록을 선택하세요.' });
    }
    const modelIds = [...new Set(body.model_ids.map(String).map((id) => id.trim()).filter(Boolean))];
    if (modelIds.length === 0 || modelIds.length > 40 || modelIds.some((id) => id.length > 256)) {
      return sendJson(res, 400, {
        error: 'MODEL_SELECTION_INVALID',
        message: 'MY 모델은 1개 이상 40개 이하로 선택하세요.',
      });
    }
    const next = saveUserOverrides(userConfigPath, { company_model_ids: modelIds }, cqrRoot);
    return sendJson(res, 200, { ok: true, company_model_ids: next.company_model_ids });
  }

  if (method === 'GET' && url.pathname === '/providers') {
    return sendJson(res, 200, { providers: providerStore.listPublic() });
  }

  if (method === 'POST' && url.pathname === '/providers/user') {
    license.assertWritable();
    license.assertFeature('manager');
    const ovr = getOverrides();
    if (ovr.local_only) {
      return sendJson(res, 403, {
        error: 'LOCAL_ONLY_BLOCKED',
        message: '로컬 전용 모드에서는 개인 클라우드 API를 추가할 수 없습니다.',
      });
    }
    const body = JSON.parse(await readBody(req)) as {
      name?: string;
      base_url?: string;
      model_id?: string;
      api_key?: string;
      compatibility?: 'openai' | 'anthropic';
    };
    try {
      const providers = providerStore.createUserProvider({
        name: body.name ?? 'Personal API',
        base_url: body.base_url ?? '',
        model_id: body.model_id ?? '',
        api_key: body.api_key ?? '',
        compatibility: body.compatibility as 'openai' | 'anthropic',
      });
      return sendJson(res, 200, { providers });
    } catch (e: unknown) {
      if (e instanceof ProviderError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  const providerUserDelete = url.pathname.match(/^\/providers\/user\/([^/]+)$/);
  if (method === 'DELETE' && providerUserDelete) {
    license.assertWritable();
    license.assertFeature('manager');
    try {
      const providers = providerStore.deleteUserProvider(decodeURIComponent(providerUserDelete[1]));
      return sendJson(res, 200, { providers });
    } catch (e: unknown) {
      if (e instanceof ProviderError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  const providerKeyMatch = url.pathname.match(/^\/providers\/([^/]+)\/key$/);
  if (providerKeyMatch) {
    const providerId = providerKeyMatch[1];
    if (method === 'PUT') {
      license.assertWritable();
      license.assertFeature('manager');
      const ovr = getOverrides();
      if (ovr.local_only && !isProviderAllowedLocalOnly(providerId, providerStore.listDefinitions())) {
        return sendJson(res, 403, {
          error: 'LOCAL_ONLY_BLOCKED',
          message: '로컬 전용 모드에서는 로컬 전용으로 표시된 프로바이더만 등록할 수 있습니다.',
        });
      }
      const body = JSON.parse(await readBody(req)) as {
        api_key: string;
        base_url?: string;
        model_id?: string;
        name?: string;
      };
      try {
        const providers = providerStore.saveKey(providerId, body.api_key, {
          base_url: body.base_url,
          model_id: body.model_id,
          name: body.name,
        });
        const def = providerStore.getDefinition(providerId);
        if (def?.custom || def?.user_defined) {
          invalidateRemoteModelCache(providerId);
        }
        return sendJson(res, 200, { providers });
      } catch (e: unknown) {
        if (e instanceof ProviderError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
    if (method === 'DELETE') {
      license.assertWritable();
      license.assertFeature('manager');
      try {
        const providers = providerStore.deleteKey(providerId);
        return sendJson(res, 200, { providers });
      } catch (e: unknown) {
        if (e instanceof ProviderError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
  }

  const providerTestMatch = url.pathname.match(/^\/providers\/([^/]+)\/test$/);
  if (method === 'POST' && providerTestMatch) {
    license.assertFeature('manager');
    const providerId = providerTestMatch[1];
    const def = providerStore.getDefinition(providerId);
    if (!def) {
      return sendJson(res, 404, {
        provider_id: providerId,
        ok: false,
        error: 'PROVIDER_UNKNOWN',
        note: 'Unknown provider',
      });
    }
    const secret = providerStore.getSecret(providerId);
    let testBody: {
      api_key?: string;
      base_url?: string;
      model_id?: string;
    } = {};
    try {
      const raw = await readBody(req);
      if (raw.trim()) testBody = JSON.parse(raw) as typeof testBody;
    } catch {
      return sendJson(res, 400, {
        provider_id: providerId,
        ok: false,
        note: 'Invalid test request body',
        error: 'BAD_REQUEST',
      });
    }

    const apiKey = testBody.api_key?.trim() || secret?.api_key || '';
    const baseUrl = (
      providerId === 'custom'
        ? def.base_url
        : testBody.base_url?.trim() || secret?.base_url || def?.base_url || ''
    ).replace(/\/$/, '');
    let modelId =
      testBody.model_id?.trim() || secret?.model_id?.trim() || def?.default_model || '';
    let listErr: string | null = null;
    let listedModels: string[] = [];

    if (def?.custom && apiKey && baseUrl) {
      try {
        listedModels = await listRemoteModels(baseUrl, apiKey);
        if (providerId === 'custom' && listedModels.length && !listedModels.includes(modelId)
          && listedModels.every(id => id === 'qwen/qwen4-35b-a3b' || id === 'qwen/qwen4-max')) {
          modelId = listedModels.find(id => id === 'qwen/qwen4-35b-a3b') ?? listedModels[0]!;
        }
        const curated = curateRemoteModels(listedModels);
        if (!modelId) {
          modelId =
            resolveDefaultOwuiModel(listedModels) ?? curated[0]?.id ?? listedModels[0] ?? '';
        }
      } catch (e: unknown) {
        listErr = e instanceof Error ? e.message : String(e);
      }
    }

    if (!apiKey || !baseUrl || !modelId) {
      const note =
        listErr ??
        (listedModels.length === 0 && def?.custom
          ? 'Remote model list is empty. Save settings, then retry. Check the company OpenRouter API key.'
          : 'API key, Base URL, or Model ID is missing.');
      return sendJson(res, 502, {
        provider_id: providerId,
        ok: false,
        note,
        models_count: listedModels.length,
        error: 'PROVIDER_NOT_CONFIGURED',
      });
    }

    const selection = await selectWireApiAtConfiguration(
      { ...def, base_url: baseUrl },
      modelId,
      secret?.wire_api,
      (candidate) => testConnection(baseUrl, apiKey, modelId, candidate),
    );
    const { result, selected: selectedWireApi, attempts } = selection;
    const nativeProbe =
      result.ok && selectedWireApi && def.kind === 'openai_compatible'
        ? await testNativeToolConnection(baseUrl, apiKey, modelId, selectedWireApi)
        : null;
    const nativeRequired = selectedWireApi ? requiresNativeTools(selectedWireApi) : false;
    const selectedToolProtocol = nativeRequired || nativeProbe?.ok ? 'native' as const : 'text' as const;
    if (result.ok && selectedWireApi && nativeRequired && !nativeProbe?.ok) {
      return sendJson(res, 502, {
        provider_id: providerId,
        ok: false,
        error: 'NATIVE_TOOLS_REQUIRED',
        note: `${wireApiLabel(selectedWireApi)} 연결은 됐지만 네이티브 function tools가 지원되지 않습니다: ${nativeProbe?.note ?? 'probe unavailable'}`,
        models_count: def?.custom ? listedModels.length : undefined,
        models_count_shown: def?.custom ? curateRemoteModels(listedModels).length : undefined,
        chat_base_url: result.chat_base_url,
        wire_api: selectedWireApi,
        tool_protocol: 'native',
        native_tools_ok: false,
        configuration_attempts: attempts.length > 1 ? attempts : undefined,
      });
    }
    if (
      result.ok
      && selectedWireApi
      && (
        secret?.wire_api !== selectedWireApi
        || (providerId === 'custom' && secret?.api_key === apiKey && secret?.model_id !== modelId && modelId.startsWith('qwen/qwen4-'))
        || secret?.tool_protocol !== selectedToolProtocol
      )
    ) {
      providerStore.saveKey(providerId, '', {
        base_url: baseUrl,
        model_id: modelId,
        wire_api: selectedWireApi,
        tool_protocol: selectedToolProtocol,
      });
    }
    let modelsCount = listedModels.length;
    let modelsShown = def?.custom ? curateRemoteModels(listedModels).length : listedModels.length;
    let note = result.note;
    if (def?.custom && result.ok) {
      if (modelsCount === 0) {
        try {
          listedModels = await listRemoteModels(baseUrl, apiKey);
          modelsCount = listedModels.length;
          modelsShown = curateRemoteModels(listedModels).length;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          note = `OK · chat works, model list failed: ${msg.slice(0, 120)}`;
        }
      }
      if (modelsCount > 0) {
        note = `${result.note} · 원격 ${modelsCount}개 → 표시 ${modelsShown}개`;
      } else if (result.ok && !note.includes('model list failed')) {
        note = 'OK · chat works but 0 models listed';
      }
    }
    if (result.ok && nativeProbe) {
      note = nativeProbe.ok
        ? `${note} · 네이티브 tools 고정`
        : `${note} · Chat Completions TEXT tools 호환 모드 (${nativeProbe.note})`;
    }
    return sendJson(res, result.ok ? 200 : 502, {
      provider_id: providerId,
      ok: result.ok,
      note,
      models_count: def?.custom ? modelsCount : undefined,
      models_count_shown: def?.custom ? modelsShown : undefined,
      chat_base_url: result.chat_base_url,
      wire_api: selectedWireApi,
      tool_protocol: selectedToolProtocol,
      native_tools_ok: nativeProbe?.ok ?? false,
      configuration_attempts: attempts.length > 1 ? attempts : undefined,
    });
  }

  if (method === 'PUT' && url.pathname === '/providers/default') {
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { id: string | null };
    const providers = providerStore.setDefault(body.id ?? null);
    return sendJson(res, 200, { providers });
  }

  if (method === 'GET' && url.pathname === '/models') {
    const kind = url.searchParams.get('kind') as ModelKind | null;
    const doc = modelRegistry.load();
    let list = doc.models;
    if (kind === 'llm' || kind === 'image') list = list.filter((m) => m.kind === kind);
    return sendJson(res, 200, {
      ...doc,
      models: list,
      llama_binary: llamaBinary,
    });
  }

  if (method === 'GET' && url.pathname === '/models/runtime') {
    return sendJson(res, 200, { llama_binary: llamaBinary });
  }

  if (method === 'POST' && url.pathname === '/models/upload') {
    license.assertWritable();
    license.assertFeature('manager');
    license.assertFeature('local_models');
    const result = await modelUpload.uploadFromRequest(req);
    return sendJson(res, 201, result);
  }

  if (method === 'POST' && url.pathname === '/models/scan') {
    license.assertFeature('manager');
    license.assertFeature('local_models');
    const doc = modelRegistry.scan();
    return sendJson(res, 200, doc);
  }

  if (method === 'PUT' && url.pathname === '/models/default') {
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { kind: ModelKind; id: string | null };
    if (body.kind !== 'llm' && body.kind !== 'image') {
      return sendJson(res, 400, { error: 'INVALID_KIND' });
    }
    try {
      const doc = modelRegistry.setDefault(body.kind, body.id);
      return sendJson(res, 200, doc);
    } catch {
      return sendJson(res, 404, { error: 'MODEL_NOT_FOUND' });
    }
  }

  const verifyModelMatch = url.pathname.match(/^\/models\/([^/]+)\/verify$/);
  if (method === 'POST' && verifyModelMatch) {
    license.assertFeature('manager');
    license.assertFeature('local_models');
    const id = verifyModelMatch[1];
    const m = modelRegistry.getById(id);
    if (!m) return sendJson(res, 404, { error: 'MODEL_NOT_FOUND' });
    if (m.kind !== 'llm') {
      return sendJson(res, 400, { error: 'VERIFY_LLM_ONLY' });
    }
    const deep = url.searchParams.get('deep') === '1';
    let result: { ok: boolean; note: string };
    if (deep && llamaBinary.found && llamaBinary.path) {
      result = await deepVerifyWithServer(m.path, llamaBinary.path);
    } else {
      result = quickVerifyGguf(m.path);
      if (result.ok && !llamaBinary.found) {
        result = { ok: true, note: 'GGUF_OK_BINARY_MISSING' };
      }
    }
    const doc = modelRegistry.updateVerification(id, result.ok, result.note);
    return sendJson(res, 200, { id, ...result, registry: doc });
  }

  return NEXT_ROUTE;
}
