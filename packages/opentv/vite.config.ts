import { BRAND, BRAND_HOST, BRAND_KEYWORDS, DISPLAY_NAMES, LEGACY_STORAGE_PREFIXES, MAC_APP_NAME, brandViteDefine } from '../../shared/brand.ts';
import { resolve } from 'node:path';
import { esmExternalRequirePlugin } from 'rolldown/plugins';
import { defineConfig, loadEnv, normalizePath } from 'vite';

const peers = [/^react(?:-dom|-router)?(?:\/|$)/, /^@opendesignai\/(?:shell-sdk|contracts)(?:\/|$)/];
const storeReact = (id: string, importer?: string) =>
  id === 'react' && !!importer && normalizePath(importer).includes('/use-sync-external-store/cjs/');

export default defineConfig({
  base: './',
  publicDir: false,
  define: { ...brandViteDefine(loadEnv('production', import.meta.dirname, 'GITHUB_REPOSITORY')), __OPENTV_MOUNTED__: 'true', 'process.env.NODE_ENV': JSON.stringify('production') },
  resolve: {
    alias: {
      // Library mode bundles static CSS into the entry. Keep settings, voice companion & home toast in their lazy chunks.
      '@/components/settings/settingsStyles': resolve(import.meta.dirname, '../../web/src/components/settings/settings-center.css') + '?inline',
      '@/components/voice/voiceStyles': resolve(import.meta.dirname, '../../web/src/components/voice/voice-companion.css') + '?inline',
      '@/components/home/homeToastStyles': resolve(import.meta.dirname, '../../web/src/components/home/home-toast.css') + '?inline',
      '@/components/home/homeMotionStyles': resolve(import.meta.dirname, '../../web/src/components/home/home-motion.css') + '?inline',
      '@shared': resolve(import.meta.dirname, '../../shared'),
      '@': resolve(import.meta.dirname, '../../web/src'),
    },
  },
  plugins: [
    {
      // Home placements require standalone pricing, which is disabled inside the shell.
      name: 'opentv:standalone-campaign',
      load(id) {
        if (id === normalizePath(resolve(import.meta.dirname, '../../web/src/components/chrome/home-campaign.css'))) return '';
      },
    },
    {
      // Emit only the shared brand values used by the mounted UI. Keeping each export
      // separate lets the bundler drop standalone metadata and desktop-only contracts.
      name: 'opentv:mounted-brand',
      load(id) {
        if (id !== normalizePath(resolve(import.meta.dirname, '../../shared/brand.ts'))) return;
        const { displayName, websiteUrl, slug, repositorySlug } = BRAND;
        const values = {
          BRAND: { displayName, websiteUrl, slug, repositorySlug, legacy: { archiveExtensions: BRAND.legacy.archiveExtensions } },
          DISPLAY_NAMES, BRAND_HOST, BRAND_KEYWORDS, LEGACY_STORAGE_PREFIXES, MAC_APP_NAME,
        };
        return Object.entries(values).map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};`).join('\n');
      },
    },
    {
      name: 'opentv:store-react-peer',
      enforce: 'pre',
      resolveId(id, importer) {
        if (storeReact(id, importer)) return resolve(import.meta.dirname, 'build/react-peer.js');
      },
    },
    esmExternalRequirePlugin({ external: peers }),
  ],
  build: {
    // Keep lazy import specifiers as string literals for the remote module checker.
    minify: 'terser',
    terserOptions: { maxWorkers: 4, module: true, ecma: 2022, compress: { passes: 3 } },
    lib: { entry: 'src/App.tsx', formats: ['es'], fileName: 'App', cssFileName: 'opentv' },
    rolldownOptions: {
      output: { assetFileNames: '[name]-[hash][extname]' },
      external: (id, importer) => peers.some((peer) => peer.test(id)) && !storeReact(id, importer),
    },
  },
});
