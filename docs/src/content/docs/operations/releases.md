---
title: Releases
description: How a change reaches production, and how to roll back.
sidebar:
  order: 3
---

Every merge to `main` is a release.

1. The `test` job runs the type check, the unit and route tests, the build, the client
   size budget and the HTTP conformance suite.
2. The `build` job builds the image and pushes `registry…/undefined83-org/paste/main`.
3. The `promote` job records the image digest; the deployment promoter pins it in
   `paste/release.yaml`, and Flux rolls it out.
4. Trivy scans the published image.

The `docs` job builds this site on every merge request, and the `pages` job publishes it from
`main`.

## Rolling back

Pin the previous image digest in `paste/release.yaml`. Schema changes are additive, so older
images run on a newer database, with these exceptions:

| Change | Before running an older image |
|---|---|
| API token expiry and scopes | stop the app, run `paste-admin revert-token-policy` |
| Conversion jobs table | stop the app and worker, run `paste-admin revert-conversions` (parks jobs, deletes nothing) |
| Object storage | an image from before it cannot read rows on `s3`; roll back only while no row is there |

Live pages need nothing: older images ignore the new column. The engineering notes in the
repository's `docs/` folder describe each migration.
