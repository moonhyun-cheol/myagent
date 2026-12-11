// Route group: /organization-module/*, /organization-features/*.
// Split out of routes/dispatch.ts (N5). dispatch.ts ROUTE_TABLE calls the groups in their
// original order; the first group that answers wins, so moving routes between groups or
// reordering the table changes behavior.
import {
  describeOrganizationModuleStatus,
  installOrganizationModule,
  OrganizationModuleError,
} from '../updates/organization-module-installer.js';
import {
  applyOrganizationModuleUpdate,
  checkOrganizationModuleUpdate,
} from '../updates/organization-module-feed.js';
import {
  disableOrganizationFeature,
  enableOrganizationFeature,
  getOrganizationFeatureStatus,
  installOrganizationFeatureFromZip,
  listOrganizationFeatures,
  OrganizationFeatureError,
  removeOrganizationFeature,
} from '../features/organization-feature-manager.js';
import { sendJson, readBody } from '../http/json.js';
import { NEXT_ROUTE, type RouteContext, type RouteOutcome } from './route-context.js';

export async function handleOrganizationRoutes(rc: RouteContext): Promise<RouteOutcome> {
  const { req, res, url, method } = rc;
  const { cqrRoot, license } = rc.ctx;

  if (method === 'GET' && url.pathname === '/organization-module') {
    return sendJson(res, 200, describeOrganizationModuleStatus(cqrRoot));
  }

  if (method === 'GET' && url.pathname === '/organization-features') {
    return sendJson(res, 200, { features: listOrganizationFeatures(cqrRoot) });
  }

  if (method === 'POST' && url.pathname === '/organization-features/install') {
    license.assertWritable();
    try {
      const body = JSON.parse(await readBody(req)) as {
        zip_path?: string;
        enable?: boolean;
        confirm?: boolean;
      };
      if (body.confirm !== true) {
        return sendJson(res, 400, {
          error: 'FEATURE_CONFIRM_REQUIRED',
          message: 'install에는 confirm=true가 필요합니다.',
        });
      }
      const zipPath = String(body.zip_path ?? '').trim();
      if (!zipPath) {
        return sendJson(res, 400, { error: 'FEATURE_ZIP_REQUIRED', message: 'zip_path가 필요합니다.' });
      }
      const installed = installOrganizationFeatureFromZip(cqrRoot, zipPath, {
        enable: body.enable === true,
      });
      return sendJson(res, 200, {
        ok: true,
        feature: installed.feature,
        root: installed.root,
        enabled: installed.enabled,
      });
    } catch (e: unknown) {
      if (e instanceof OrganizationFeatureError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  {
    const enableMatch = url.pathname.match(
      /^\/organization-features\/([a-z][a-z0-9_.-]{0,96})\/enable$/,
    );
    if (method === 'POST' && enableMatch) {
      license.assertWritable();
      try {
        const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
        const status = enableOrganizationFeature(cqrRoot, enableMatch[1], {
          confirm: body.confirm,
        });
        return sendJson(res, 200, { ok: true, feature: status });
      } catch (e: unknown) {
        if (e instanceof OrganizationFeatureError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
    const disableMatch = url.pathname.match(
      /^\/organization-features\/([a-z][a-z0-9_.-]{0,96})\/disable$/,
    );
    if (method === 'POST' && disableMatch) {
      license.assertWritable();
      try {
        const body = JSON.parse(await readBody(req)) as { confirm?: boolean };
        const status = disableOrganizationFeature(cqrRoot, disableMatch[1], {
          confirm: body.confirm,
        });
        return sendJson(res, 200, { ok: true, feature: status });
      } catch (e: unknown) {
        if (e instanceof OrganizationFeatureError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
    const featureMatch = url.pathname.match(/^\/organization-features\/([a-z][a-z0-9_.-]{0,96})$/);
    if (method === 'GET' && featureMatch) {
      const status = getOrganizationFeatureStatus(cqrRoot, featureMatch[1]);
      if (!status) return sendJson(res, 404, { error: 'FEATURE_NOT_FOUND' });
      return sendJson(res, 200, status);
    }
    if (method === 'DELETE' && featureMatch) {
      license.assertWritable();
      try {
        const body = JSON.parse(await readBody(req).catch(() => '{}')) as {
          confirm?: boolean;
          force?: boolean;
        };
        const result = removeOrganizationFeature(cqrRoot, featureMatch[1], {
          confirm: body.confirm === true,
          force: body.force === true,
        });
        return sendJson(res, 200, result);
      } catch (e: unknown) {
        if (e instanceof OrganizationFeatureError) {
          return sendJson(res, 400, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
  }

  if (method === 'POST' && url.pathname === '/organization-module/check') {
    try {
      const update = await checkOrganizationModuleUpdate(cqrRoot);
      return sendJson(res, 200, { update });
    } catch (e: unknown) {
      if (e instanceof OrganizationModuleError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/organization-module/apply') {
    try {
      const installed = await applyOrganizationModuleUpdate(cqrRoot);
      return sendJson(res, 200, { installed });
    } catch (e: unknown) {
      if (e instanceof OrganizationModuleError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  if (method === 'POST' && url.pathname === '/organization-module/install') {
    try {
      const body = JSON.parse(await readBody(req)) as { zip_path?: string };
      if (!body.zip_path?.trim()) {
        return sendJson(res, 400, {
          error: 'MODULE_ZIP_PATH_REQUIRED',
          message: '회사 팩 ZIP 파일 경로를 입력하세요.',
        });
      }
      const result = installOrganizationModule({
        cqrRoot,
        zipPath: body.zip_path.trim().replace(/^"|"$/g, ''),
      });
      return sendJson(res, 201, {
        installed: result.installed,
        backup_root: result.backupRoot,
        modified_files: result.modifiedFiles ?? [],
      });
    } catch (e: unknown) {
      if (e instanceof OrganizationModuleError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  return NEXT_ROUTE;
}
