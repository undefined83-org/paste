# Third-Party Notices

Paste is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0`).
Runtime dependencies declared in `package.json`:

| Package | Version | License |
|---|---|---|
| `@aws-sdk/client-s3` | `3.1194.0` | Apache-2.0 |
| `@paste/auth` | `1.2.3` | AGPL-3.0-only |
| `better-sqlite3` | `13.0.3` | MIT |
| `content-disposition` | `3.1.0` | MIT |
| `file-type` | `22.4.0` | MIT |
| `fresh` | `3.0.0` | MIT |
| `image-size` | `2.4.0` | MIT |
| `marked` | `18.4.2` | MIT |
| `p-retry` | `9.0.0` | MIT |
| `pino` | `10.4.0` | MIT |
| `proper-lockfile` | `4.1.2` | MIT |
| `range-parser` | `2.0.0` | MIT |
| `rate-limiter-flexible` | `11.7.1` | ISC |
| `sanitize-html` | `2.18.2` | MIT |
| `write-file-atomic` | `7.0.1` | ISC |
| `zod` | `4.6.7` | MIT |

## Container Runtime

The published Docker image is based on Debian (`node:22-trixie-slim`) and installs `ffmpeg` / `ffprobe` from Debian packages. Full license texts for OS packages live under `/usr/share/doc/*/copyright` inside the container image.
