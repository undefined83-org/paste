// paste-admin: operator CLI (Go: cmd/admin). Logic lives in
// src/lib/server/admin-cli.ts; this file is the process entry point.
//
// Built with the app: `npm run build` bundles it to build/scripts/admin.js
// (vite.scripts.config.ts), because the $lib/extensionless imports it pulls
// in cannot run under `node --experimental-strip-types`. In the container it
// is on PATH as `paste-admin`.
import { runAdmin } from '../src/lib/server/admin-cli';

runAdmin(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
}).then((code) => {
  process.exitCode = code;
});
