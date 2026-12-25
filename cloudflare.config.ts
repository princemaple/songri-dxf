import {defineConfig} from 'cf/config';

export default defineConfig({
  worker: {
    name: 'songri-dxf',
    compatibilityDate: '2025-01-01',
    workersDev: false,
    domains: ['dxf.songri.com'],
  },
});
