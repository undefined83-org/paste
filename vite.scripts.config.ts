// Bundles the operator CLIs and the conversion worker (scripts/*.ts) into build/scripts/*.js so they
// run with plain `node` in the production image. They import the same
// storage/config/auth modules the server uses; those use $lib and
// extensionless imports, which Node's type stripping cannot resolve, so they
// are bundled rather than run from source. Runtime dependencies
// (better-sqlite3 etc.) and node: builtins stay external and come from the
// image's pruned node_modules.
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };

const external = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies ?? {}),
];

export default defineConfig({
  publicDir: false,
  resolve: {
    alias: { $lib: fileURLToPath(new URL('./src/lib', import.meta.url)) },
  },
  build: {
    ssr: true,
    outDir: 'build/scripts',
    emptyOutDir: false,
    target: 'node22',
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: {
        admin: 'scripts/admin.ts',
        'verify-restore': 'scripts/verify-restore.ts',
        worker: 'scripts/worker.ts',
      },
      external: (id) => external.some((e) => id === e || id.startsWith(`${e}/`)),
      output: { format: 'esm', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
    },
  },
});
