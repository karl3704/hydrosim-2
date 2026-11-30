import react from '@vitejs/plugin-react';
import { defineConfig, type PluginOption } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig(({ mode }) => {
  const isOffline = mode === 'offline';
  const basePath = isOffline ? './' : (process.env.VITE_BASE_PATH ?? './');

  const plugins: PluginOption[] = [react()];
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
      format: 'es',
    },
  };
});
