// Module resolve hook for worker threads that must load the app's TypeScript
// sources directly (Node type transformation, no bundler): maps `$lib/...`
// to src/lib and resolves extensionless relative imports to `.ts` or
// `/index.ts`, the way Vite does. Test-only.
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const libRoot = new URL('../../', import.meta.url); // src/lib/

function candidate(url) {
  const p = fileURLToPath(url);
  if (existsSync(p) && statSync(p).isFile()) return url;
  for (const ext of ['.ts', '.js', '/index.ts', '/index.js']) {
    if (existsSync(p + ext)) return pathToFileURL(p + ext).href;
  }
  return null;
}

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('$lib/')) {
    const found = candidate(new URL(specifier.slice(5), libRoot).href);
    if (found) return { url: found, shortCircuit: true };
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    const found = candidate(new URL(specifier, context.parentURL).href);
    if (found) return { url: found, shortCircuit: true };
  }
  return next(specifier, context);
}
