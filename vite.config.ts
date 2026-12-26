import adapter from '@sveltejs/adapter-node';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    // Public pages and crawlers see one URL per language; keep URL + baseLocale deterministic.
    paraglideVitePlugin({
      project: './project.inlang',
      outdir: './src/lib/paraglide',
      emitTsDeclarations: true,
      strategy: ['url', 'baseLocale'],
    }),
    // SvelteKit 3 takes its configuration here; svelte.config.js is no longer read.
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({ out: 'build' }),
      // Go served its assets under /static/; public/static keeps those URLs.
      files: { assets: 'public' },
      // SvelteKit's check rejects form-type POSTs with no Origin header, which
      // breaks curl/agent multipart uploads to /api. pipeline.ts applies the
      // same check only to requests signed in with the browser session cookie.
      // '*' turns the check off (SvelteKit 3 replacement for checkOrigin: false).
      csrf: { trustedOrigins: ['*'] },
    }),
  ],
  test: { include: ['src/**/*.test.ts', 'test/**/*.test.ts'], environment: 'node', pool: 'forks', testTimeout: 20_000 },
});
