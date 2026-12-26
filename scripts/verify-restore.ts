// verify-restore: restore/damage detector (Go: cmd/verify-restore). Logic
// lives in src/lib/server/verify-cli.ts; this file is the process entry point.
//
// Built with the app: `npm run build` bundles it to
// build/scripts/verify-restore.js (vite.scripts.config.ts). In the container
// it is on PATH as `verify-restore`.
import { runVerifyRestore } from '../src/lib/server/verify-cli';

runVerifyRestore(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
}).then((code) => {
  process.exitCode = code;
});
