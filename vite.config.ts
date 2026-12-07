import { defineConfig } from 'vite';

export default defineConfig({
  // autk-map is linked from the sibling Autark checkout (../autark); its readers (geotiff, ...) load on demand.
  server: { fs: { allow: ['..'] } },
  build: { target: 'es2022' },
});
