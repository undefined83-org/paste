// The object store the config asks for (paste#21), shared by the server
// (app.ts) and the operator CLIs. Kept out of config.ts so reading config
// never loads the S3 client.
import { s3SettingsPresent, type Config } from './config';
import { S3ObjectStore, type ObjectStore } from './storage';

/**
 * The bucket client whenever the S3 settings are present (validated
 * complete by validateObjectStore), whatever OBJECT_STORE says: rows already
 * in the bucket stay readable after a switch back to 'fs'. Null without
 * settings.
 */
export function objectStoreFor(c: Pick<Config, 'objectStore' | 's3'>): ObjectStore | null {
  return c.objectStore === 's3' || s3SettingsPresent(c) ? new S3ObjectStore(c.s3) : null;
}
