import {defineConfig} from 'cf/config';

export default defineConfig({
  worker: {
    name: 'songri-dxf',
    compatibilityDate: '2025-01-01',
    workersDev: false,
    previewUrls: true,
    domains: ['dxf.songri.com'],
  },
});
