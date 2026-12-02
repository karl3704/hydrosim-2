import react from '@vitejs/plugin-react';
import { defineConfig, type PluginOption } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

/**
 * Rewrites the ES module Worker constructor in `workerClient.ts` to Vite's `?worker&inline`
 * factory strictly during `--mode offline`, so `dist-offline/index.html` is a true 100%
 * standalone single HTML file that runs from `file://` with zero sidecar JS chunks.
 */
function inlineOfflineWorkerPlugin(): PluginOption {
  const workerCtorPattern =
    /new Worker\(\s*new URL\(\s*['"]\.\/simWorker\.ts['"]\s*,\s*import\.meta\.url\s*\)\s*,\s*\{\s*type:\s*['"]module['"]\s*\}\s*,?\s*\)/;
  return {
    name: 'hydrosim-inline-offline-worker',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/src/worker/workerClient.ts')) return null;
      if (!workerCtorPattern.test(code)) {
        throw new Error(
          'hydrosim-inline-offline-worker: could not locate simWorker constructor in src/worker/workerClient.ts',
        );
      }
      return {
        code: `import InlineSimWorker from './simWorker.ts?worker&inline';\n${code.replace(workerCtorPattern, 'new InlineSimWorker()')}`,
        map: null,
      };
    },
  };
}

export default defineConfig(({ mode }) => {
  const isOffline = mode === 'offline';
  const basePath = isOffline ? './' : (process.env.VITE_BASE_PATH ?? './');

  const plugins: PluginOption[] = [];
  if (isOffline) {
    plugins.push(inlineOfflineWorkerPlugin());
  }
  plugins.push(react());
  if (isOffline) {
    plugins.push(viteSingleFile());
  }

  return {
    base: basePath,
    plugins,
    build: {
      outDir: isOffline ? 'dist-offline' : 'dist',
      emptyOutDir: true,
      target: 'es2022',
      sourcemap: !isOffline,
    },
    worker: {
      format: isOffline ? 'iife' : 'es',
    },
  };
});
