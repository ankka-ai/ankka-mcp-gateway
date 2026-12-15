import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

// Reuse the same compiled Worker and SQLite directory across workerd restarts.
export async function installedSourceRuntime(gateway, directory) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./installed-source-removal-worker.mjs', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers'] });
  return () => new Miniflare({ host: '127.0.0.1', port: 0, cf: false,
    unsafeDevRegistryPath: join(directory, 'registry'), resourcePersistencePath: join(directory, 'storage'),
    workers: [{ config: { name: 'installed-removal-runtime', compatibilityDate: '2026-08-14',
      manifest: { mainModule: 'fixture.mjs', modules: { 'fixture.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } } },
      env: { ...Object.fromEntries(Object.entries(gateway.env).filter(([key]) => key !== 'ADMIN_STATE')
        .map(([key, value]) => [key, { type: 'text', value }])),
      ADMIN_STATE: { type: 'durable-object', worker: 'installed-removal-runtime', exportName: 'RemovalState' } },
      exports: { RemovalState: { type: 'durable-object', storage: 'sqlite' } } },
    dev: { outboundService: { type: 'fetcher', handler: (request) => {
      assert.equal(new URL(request.url).origin, 'https://api.cloudflare.com');
      // The outbound service transport reconstructs Request.redirect. The
      // production fetch already selected manual redirects before this hop.
      return gateway.provider.fetch(new Request(request.url, { method: request.method, headers: request.headers,
        body: request.body, duplex: 'half', redirect: 'manual' }));
    } } } }] });
}
