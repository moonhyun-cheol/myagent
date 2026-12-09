// Route group: /skills*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import {
  listAllSkills,
  listSelectableSkills,
  isBundledSkillId,
  getSkillSystemPromptByMode,
} from '../skills/skill-registry.js';
import { UserSkillError } from '../skills/user-skill-store.js';
import { scanSkillPromptSize } from '../skills/skill-size-scan.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleSkillRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license, userSkillStore } = rc.ctx;

  if (method === 'GET' && url.pathname === '/skills') {
    license.assertFeature('chat');
    return sendJson(res, 200, {
      skills: listAllSkills(cqrRoot),
      capabilities: {},
    });
  }

  if (method === 'GET' && url.pathname === '/skills/selectable') {
    license.assertFeature('chat');
    return sendJson(res, 200, { skills: listSelectableSkills(cqrRoot) });
  }

  if (method === 'POST' && url.pathname === '/skills') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as {
        id: string;
        label: string;
        prompt: string;
        anchors_ko?: string[];
        anchors_en?: string[];
      };
      if (isBundledSkillId(body.id)) {
        return sendJson(res, 403, { error: 'BUNDLED_SKILL_ID' });
      }
      const rec = userSkillStore.create(body);
      return sendJson(res, 201, rec);
    } catch (e: unknown) {
      if (e instanceof UserSkillError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/skills/package') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as { zip_path?: string };
      if (!body.zip_path?.trim()) {
        return sendJson(res, 400, { error: 'SKILL_ZIP_PATH_REQUIRED', message: 'ZIP 파일 경로를 입력하세요.' });
      }
      const rec = userSkillStore.installPackage(body.zip_path, isBundledSkillId);
      let sizeReport: ReturnType<typeof scanSkillPromptSize> = null;
      try {
        sizeReport = scanSkillPromptSize(`user:${rec.id}`, cqrRoot);
      } catch {
        sizeReport = null;
      }
      return sendJson(res, 201, {
        ...rec,
        mode: `user:${rec.id}`,
        source: 'user',
        editable: false,
        removable: true,
        ...(sizeReport ? { size_report: sizeReport } : {}),
      });
    } catch (e: unknown) {
      if (e instanceof UserSkillError) {
        return sendJson(res, 400, {
          error: e.code,
          message: e.message,
          ...(e.existing ? { existing_id: e.existing.id, existing_label: e.existing.label } : {}),
        });
      }
      throw e;
    }
  }
  const skillMatch = url.pathname.match(/^\/skills\/([^/]+)$/);
  if (skillMatch) {
    const skillId = decodeURIComponent(skillMatch[1]);
    if (method === 'GET') {
      license.assertFeature('chat');
      if (isBundledSkillId(skillId)) {
        const bundled = listAllSkills(cqrRoot).find((s) => s.id === skillId);
        if (!bundled) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const prompt = getSkillSystemPromptByMode(bundled.mode, cqrRoot);
        return sendJson(res, 200, { ...bundled, prompt: prompt ?? '' });
      }
      const rec = userSkillStore.get(skillId);
      if (!rec) return sendJson(res, 404, { error: 'NOT_FOUND' });
      return sendJson(res, 200, {
        id: rec.id,
        label: rec.label,
        mode: `user:${rec.id}`,
        source: 'user',
        editable: rec.install_kind !== 'package',
        removable: true,
        install_kind: rec.install_kind ?? 'prompt',
        description: rec.description,
        file_count: rec.file_count,
        anchors_ko: rec.anchors_ko,
        anchors_en: rec.anchors_en,
        prompt: rec.prompt,
        created_at: rec.created_at,
        updated_at: rec.updated_at,
      });
    }
    if (method === 'PUT') {
      license.assertWritable();
      license.assertFeature('chat');
      if (isBundledSkillId(skillId)) {
        return sendJson(res, 403, { error: 'BUNDLED_SKILL_READONLY' });
      }
      try {
        const body = JSON.parse(await readBody(req)) as {
          label?: string;
          prompt?: string;
          anchors_ko?: string[];
          anchors_en?: string[];
        };
        const rec = userSkillStore.update(skillId, body);
        return sendJson(res, 200, rec);
      } catch (e: unknown) {
        if (e instanceof UserSkillError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
    if (method === 'DELETE') {
      license.assertWritable();
      license.assertFeature('chat');
      if (isBundledSkillId(skillId)) {
        return sendJson(res, 403, { error: 'BUNDLED_SKILL_READONLY' });
      }
      const ok = userSkillStore.delete(skillId);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
  }

  if (method === 'POST' && url.pathname === '/skills') {
    license.assertWritable();
    license.assertFeature('chat');
    try {
      const body = JSON.parse(await readBody(req)) as {
        id: string;
        label: string;
        prompt: string;
        anchors_ko?: string[];
        anchors_en?: string[];
      };
      if (isBundledSkillId(body.id)) {
        return sendJson(res, 403, { error: 'BUNDLED_SKILL_ID' });
      }
      const rec = userSkillStore.create(body);
      return sendJson(res, 201, rec);
    } catch (e: unknown) {
      if (e instanceof UserSkillError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  return NEXT_ROUTE;
}
