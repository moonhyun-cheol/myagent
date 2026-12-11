// Route group: /config/*, /error-report/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import { SecurityError } from '../security/errors.js';
import { assertDevWorkspaceRoot } from '../security/dev-workspace-guard.js';
import { probeWorkspaceCapabilities } from '../security/workspace-capabilities.js';
import { hasNasWriteConsent, buildNasWriteConsent } from '../security/nas-write-consent.js';
import { saveUserOverrides } from '../config/user-overrides.js';
import {
  ensureUserAgentsMd,
  resetUserAgentsMdToTemplate,
  saveUserAgentsMd,
} from '../config/user-agents-store.js';
import { getErrorReportPublicConfig, sendErrorReportNow } from '../support/error-report-service.js';
import type { ErrorReportSettings } from '../config/user-overrides.js';
import { sendJson, readBody } from '../http/json.js';
import {
  APPROVAL_REVIEWER_CANDIDATES,
  APPROVAL_REVIEWER_DEFAULT,
  parseApprovalReviewerPreference,
  reviewToolApproval,
} from '../agent/approval-auto-review.js';
import { normalizeExecutionPolicy, type ReasoningLevel } from '../execution-policy.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleConfigRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, paths, userConfigPath, license, getOverrides, providerStore, projectStore } = rc.ctx;

  if (method === 'GET' && url.pathname === '/config/error-report') {
    license.assertFeature('manager');
    return sendJson(res, 200, getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir));
  }

  if (method === 'PUT' && url.pathname === '/config/error-report') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as ErrorReportSettings;
    const current = getOverrides();
    const nextReport: ErrorReportSettings = {
      ...(current.error_report ?? {}),
      enabled: body.enabled === true,
    };
    const next = saveUserOverrides(userConfigPath, { error_report: nextReport }, cqrRoot);
    return sendJson(res, 200, {
      ...getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir),
      error_report: next.error_report,
    });
  }

  if (method === 'PUT' && url.pathname === '/error-report/preferences') {
    license.assertWritable();
    const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
    const nextReport: ErrorReportSettings = {
      enabled: body.enabled === true,
    };
    saveUserOverrides(userConfigPath, { error_report: nextReport }, cqrRoot);
    return sendJson(res, 200, getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir));
  }

  if (method === 'POST' && url.pathname === '/config/error-report/test') {
    license.assertWritable();
    license.assertFeature('manager');
    const result = await sendErrorReportNow(
      cqrRoot,
      paths.dataDir,
      paths.vaultDir,
      {
        subject: 'MY Agent 로컬 오류 기록 테스트',
        summary: '오류 보고 화면에서 생성한 로컬 기록 테스트입니다.',
        mode: 'test',
      },
      true,
    );
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (method === 'GET' && url.pathname === '/error-report/status') {
    const pub = getErrorReportPublicConfig(cqrRoot, paths.dataDir, paths.vaultDir);
    return sendJson(res, 200, pub);
  }

  if (method === 'POST' && url.pathname === '/error-report/send') {
    const body = JSON.parse(await readBody(req)) as { note?: string };
    const note = (body.note ?? '').trim();
    const result = await sendErrorReportNow(
      cqrRoot,
      paths.dataDir,
      paths.vaultDir,
      {
        subject: 'MY Agent 수동 오류 기록',
        summary: note || '사용자가 UI의 오류 기록 버튼으로 저장했습니다.',
        mode: 'manual',
      },
      true,
    );
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (method === 'GET' && url.pathname === '/config') {
    return sendJson(res, 200, getOverrides());
  }

  if (method === 'PUT' && url.pathname === '/config/default-model') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { default_model?: unknown };
    const defaultModel = typeof body.default_model === 'string'
      ? body.default_model.trim() || 'auto'
      : 'auto';
    const next = saveUserOverrides(userConfigPath, { default_model: defaultModel }, cqrRoot);
    return sendJson(res, 200, next);
  }

  if (method === 'PUT' && url.pathname === '/config/local-only') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { local_only?: boolean };
    const next = saveUserOverrides(userConfigPath, { local_only: body.local_only === true }, cqrRoot);
    return sendJson(res, 200, next);
  }

  if (method === 'PUT' && url.pathname === '/config/agent-autopilot') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { agent_autopilot?: boolean | null };
    const agentAutopilot = body.agent_autopilot === true
      ? true
      : body.agent_autopilot === false ? false : null;
    const next = saveUserOverrides(
      userConfigPath,
      { agent_autopilot: agentAutopilot },
      cqrRoot,
    );
    return sendJson(res, 200, next);
  }

  if (method === 'PUT' && url.pathname === '/config/agent-execution-preset') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { preset?: string };
    if (body.preset !== 'delegate') {
      return sendJson(res, 400, { error: 'INVALID_PRESET', message: '지원하지 않는 에이전트 실행 프리셋입니다.' });
    }
    const root = getOverrides().dev_workspace_root?.trim();
    if (!root) return sendJson(res, 409, { error: 'NO_WORKSPACE', message: '나 대신 진행을 사용하려면 작업 폴더를 먼저 선택하세요.' });
    const capabilities = probeWorkspaceCapabilities(root);
    if (capabilities.mode !== 'read_write') {
      return sendJson(res, 409, { error: 'WORKSPACE_NOT_WRITABLE', message: capabilities.issues[0]?.message ?? '작업 폴더에 쓰기 권한이 없습니다.', capabilities });
    }
    const next = saveUserOverrides(
      userConfigPath,
      { agent_autopilot: true, approval_delegation: 'auto_review' },
      cqrRoot,
    );
    return sendJson(res, 200, next);
  }

  if (method === 'PUT' && url.pathname === '/config/agent-reasoning') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { agent_reasoning?: ReasoningLevel };
    const reasoning = normalizeExecutionPolicy({ reasoning: body.agent_reasoning }).reasoning;
    const next = saveUserOverrides(userConfigPath, { agent_reasoning: reasoning }, cqrRoot);
    return sendJson(res, 200, next);
  }

  if (method === 'PUT' && url.pathname === '/config/approval-delegation') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { approval_delegation?: string };
    const mode = body.approval_delegation === 'auto_review'
      ? 'auto_review'
      : body.approval_delegation === 'safe_local' ? 'safe_local' : 'off';
    if (mode !== 'off') {
      const root = getOverrides().dev_workspace_root?.trim();
      if (!root) return sendJson(res, 409, { error: 'NO_WORKSPACE', message: '승인 위임 전에 작업 폴더를 선택하세요.' });
      const capabilities = probeWorkspaceCapabilities(root);
      if (capabilities.mode !== 'read_write') {
        return sendJson(res, 409, { error: 'WORKSPACE_NOT_WRITABLE', message: capabilities.issues[0]?.message ?? '작업 폴더에 쓰기 권한이 없습니다.', capabilities });
      }
    }
    const next = saveUserOverrides(userConfigPath, { approval_delegation: mode }, cqrRoot);
    return sendJson(res, 200, next);
  }

  if (method === 'GET' && url.pathname === '/config/approval-reviewer') {
    const o = getOverrides();
    return sendJson(res, 200, {
      selected: o.approval_reviewer_model?.trim() || APPROVAL_REVIEWER_DEFAULT,
      default: APPROVAL_REVIEWER_DEFAULT,
      card_triage: o.approval_card_triage === true,
      candidates: APPROVAL_REVIEWER_CANDIDATES,
    });
  }

  if (method === 'PUT' && url.pathname === '/config/approval-reviewer') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { approval_reviewer_model?: unknown; approval_card_triage?: unknown };
    const patch: { approval_reviewer_model?: string; approval_card_triage?: boolean } = {};
    if ('approval_reviewer_model' in body) {
      const raw = typeof body.approval_reviewer_model === 'string' ? body.approval_reviewer_model.trim() : '';
      if (raw && !parseApprovalReviewerPreference(raw)) {
        return sendJson(res, 400, { error: 'INVALID_REVIEWER', message: '판단 모델은 provider:{id}@{model} 형식이어야 합니다.' });
      }
      // Empty or the default value = revert to the product default reviewer.
      patch.approval_reviewer_model = raw && raw !== APPROVAL_REVIEWER_DEFAULT ? raw : undefined;
    }
    if ('approval_card_triage' in body) patch.approval_card_triage = body.approval_card_triage === true;
    const next = saveUserOverrides(userConfigPath, patch, cqrRoot);
    return sendJson(res, 200, next);
  }

  if (method === 'POST' && url.pathname === '/config/approval-reviewer/test') {
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { approval_reviewer_model?: unknown };
    const preference = typeof body.approval_reviewer_model === 'string' && body.approval_reviewer_model.trim()
      ? body.approval_reviewer_model.trim()
      : getOverrides().approval_reviewer_model?.trim() || APPROVAL_REVIEWER_DEFAULT;
    const route = parseApprovalReviewerPreference(preference);
    if (!route) return sendJson(res, 400, { error: 'INVALID_REVIEWER', message: '판단 모델 형식이 올바르지 않습니다.' });
    const started = Date.now();
    const result = await reviewToolApproval({
      providerStore,
      cqrRoot,
      sessionId: 'approval-reviewer-test',
      providerId: route.providerId,
      modelId: route.modelId,
      noFallback: true,
      mode: 'delegate',
      userMessage: 'README.md 오탈자를 고쳐줘',
      request: {
        id: 'approval-reviewer-test',
        tool: 'apply_patch',
        summary: '대용량 apply_patch: README.md',
        argsPreview: JSON.stringify({ path: 'README.md', edits: [{ old_text: 'teh', new_text: 'the' }] }),
        danger: false,
        delegable: true,
      },
    });
    return sendJson(res, 200, { ...result, model: preference, duration_ms: Date.now() - started });
  }

  if (method === 'GET' && url.pathname === '/config/workspace-capabilities') {
    const root = getOverrides().dev_workspace_root?.trim();
    if (!root) return sendJson(res, 200, { mode: 'restricted', readable: false, create_delete: false, issues: [{ code: 'NO_WORKSPACE', message: '작업 폴더를 먼저 선택하세요.' }] });
    return sendJson(res, 200, probeWorkspaceCapabilities(root));
  }

  if (method === 'PUT' && url.pathname === '/config/dev-workspace') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { dev_workspace_root?: string };
    const root = (body.dev_workspace_root ?? '').trim();
    if (!root) {
      const next = saveUserOverrides(userConfigPath, { dev_workspace_root: undefined }, cqrRoot);
      return sendJson(res, 200, { ...next, active_workspace_project_id: null });
    }
    const overrides = getOverrides();
    const allowNas = hasNasWriteConsent(overrides);
    try {
      assertDevWorkspaceRoot(root, { allowNas });
    } catch (e: unknown) {
      if (e instanceof SecurityError && e.code === 'NAS_CONSENT_REQUIRED') {
        return sendJson(res, 403, { error: e.code, message: e.message });
      }
      const msg = e instanceof Error ? e.message : String(e);
      return sendJson(res, 400, { error: 'INVALID_DEV_WORKSPACE', message: msg });
    }
    const workspaceProject = projectStore.upsertWorkspaceRoot(root);
    const next = saveUserOverrides(userConfigPath, { dev_workspace_root: root }, cqrRoot);
    return sendJson(res, 200, {
      ...next,
      active_workspace_project_id: workspaceProject.id,
      workspace_root_project_id: workspaceProject.id,
    });
  }

  if (method === 'GET' && url.pathname === '/config/nas-consent') {
    const consent = getOverrides().nas_write_consent;
    return sendJson(res, 200, {
      enabled: consent?.enabled === true,
      approved_at: consent?.approved_at ?? null,
      approved_by: consent?.approved_by ?? null,
    });
  }

  if (method === 'PUT' && url.pathname === '/config/nas-consent') {
    license.assertWritable();
    license.assertFeature('manager');
    const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
    const enabled = body.enabled === true;
    const next = saveUserOverrides(
      userConfigPath,
      { nas_write_consent: buildNasWriteConsent(enabled) },
      cqrRoot,
    );
    const consent = next.nas_write_consent;
    return sendJson(res, 200, {
      enabled: consent?.enabled === true,
      approved_at: consent?.approved_at ?? null,
      approved_by: consent?.approved_by ?? null,
    });
  }

  if (method === 'GET' && url.pathname === '/config/user-agents') {
    license.assertFeature('chat');
    return sendJson(res, 200, ensureUserAgentsMd(cqrRoot, userConfigPath));
  }

  if (method === 'PUT' && url.pathname === '/config/user-agents') {
    license.assertWritable();
    license.assertFeature('chat');
    const body = JSON.parse(await readBody(req)) as { content?: unknown };
    if (typeof body.content !== 'string') {
      return sendJson(res, 400, { error: 'INVALID_CONTENT', message: 'AGENTS.md 본문(content) 문자열이 필요합니다.' });
    }
    if (body.content.length > 60_000) {
      return sendJson(res, 400, { error: 'CONTENT_TOO_LARGE', message: '개인화 지침은 60,000자 이하로 작성해 주세요.' });
    }
    return sendJson(res, 200, saveUserAgentsMd(cqrRoot, body.content, userConfigPath));
  }

  if (method === 'POST' && url.pathname === '/config/user-agents/reset') {
    license.assertWritable();
    license.assertFeature('chat');
    return sendJson(res, 200, resetUserAgentsMdToTemplate(cqrRoot, userConfigPath));
  }

  return NEXT_ROUTE;
}
