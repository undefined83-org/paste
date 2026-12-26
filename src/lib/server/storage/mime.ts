// Extension-based MIME fallback for attachments (Go: internal/storage/mime.go).
// Applied on both write (addAttachment) and read (get/listAttachments).
import { goExt } from './types';

const extMimeFallback: Record<string, string> = {
  // Video
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  // Image
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

function isGenericContentType(ct: string): boolean {
  ct = ct.trim().toLowerCase();
  if (ct === '') return true;
  const i = ct.indexOf(';');
  if (i >= 0) ct = ct.slice(0, i).trim();
  switch (ct) {
    case 'application/octet-stream':
    case 'binary/octet-stream':
    case 'application/unknown':
    case 'unknown/unknown':
      return true;
  }
  return false;
}

/** Go: EffectiveContentType. Specific stored type wins; else by extension. */
export function effectiveContentType(storedCt: string, filename: string): string {
  if (!isGenericContentType(storedCt)) return storedCt;
  const ext = goExt(filename).toLowerCase();
  if (ext !== '' && Object.hasOwn(extMimeFallback, ext)) return extMimeFallback[ext];
  if (storedCt !== '') return storedCt;
  return 'application/octet-stream';
}
