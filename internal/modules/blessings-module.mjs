/**
 * Holiday Blessings module (`节日贺卡`): encapsulates blessing state persistence,
 * holiday art/service logic, and `/blessings/*` HTTP routes.
 */

import { dirname, join } from 'node:path';
import { createBlessingStore } from '../blessing-store.mjs';
import { createBlessingService } from '../blessing-service.mjs';

export function createBlessingsModule({
  preferencesFilePath,
  packageRoot,
  routePrefix,
  petProfile,
  isOperating,
  onCelebrate,
  logger,
} = {}) {
  let blessingStore = null;
  let blessingStoreError = '';
  try {
    blessingStore = createBlessingStore(join(dirname(preferencesFilePath), 'blessing-state.json'));
  } catch (error) {
    blessingStoreError = String(error?.message ?? error);
    logger?.warn?.('computer-use: holiday blessing state is unavailable: %s', blessingStoreError);
  }

  const service = createBlessingService({
    store: blessingStore,
    manifestDir: join(packageRoot, 'assets', 'blessings'),
    routePrefix: `${routePrefix}/blessings`,
    petProfile,
    isOperating,
    onCelebrate,
  });

  function registerRoutes(scoped, { registerRoute, readJsonBody, sendJson }) {
    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/blessings/pending`,
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'use GET' });
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const preview = url.searchParams.get('preview') ?? '';
          const payload = service.pending({ preview });
          return sendJson(res, payload.status ?? 200, payload);
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: blessings pending route');

    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/blessings/seen`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'use POST' });
        try {
          const body = await readJsonBody(req) ?? {};
          return sendJson(res, 200, service.markSeen(body));
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: blessings seen route');

    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/blessings/gallery`,
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'use GET' });
        try {
          return sendJson(res, 200, { ...service.gallery(), error: blessingStoreError || null });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: blessings gallery route');

    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/blessings/config`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'use POST' });
        try {
          const body = await readJsonBody(req) ?? {};
          const payload = service.saveConfig(body?.values ?? body);
          return sendJson(res, payload.status ?? 200, payload);
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: blessings config route');

    scoped.effect(() => registerRoute({
      kind: 'exact',
      path: `${routePrefix}/blessings/art`,
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'use GET' });
        try {
          const url = new URL(req.url || '/', 'http://localhost');
          const art = service.readArt(url.searchParams.get('id') ?? '');
          if (!art) return sendJson(res, 404, { ok: false, error: '插画不存在' });
          res.statusCode = 200;
          res.setHeader('content-type', art.mime);
          res.setHeader('content-length', String(art.bytes.length));
          res.setHeader('cache-control', 'private, max-age=3600');
          res.end(art.bytes);
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    }), 'computer-use: blessings art route');
  }

  return { service, registerRoutes };
}
