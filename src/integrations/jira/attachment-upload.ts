import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { AttachmentUpload } from '../../services/jira/jira-client.js';
import { MAX_UPLOAD_ATTACHMENT_BYTES } from '../../services/jira/attachment-limit.js';
import { fileRefusal, inspectUploadFile, requireAbsolutePath } from '../../services/slack/upload-source.js';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif']);

/**
 * Check one local file for `jira_add_attachment` and read it: absolute path, size cap by `stat`
 * before any read, then PNG/JPEG/GIF by magic bytes; the bytes read must match the inspected size and
 * sha256. Throws a `fileRefusal` otherwise.
 */
export async function readAttachmentImage(file: string): Promise<AttachmentUpload> {
  requireAbsolutePath(file);
  // A path stat cannot read is refused by inspectUploadFile below with its own code.
  const info = await stat(file).catch(() => undefined);
  if (info && info.size > MAX_UPLOAD_ATTACHMENT_BYTES) {
    throw fileRefusal('file_too_large', file, `files over ${MAX_UPLOAD_ATTACHMENT_BYTES} bytes cannot be attached`);
  }
  const inspection = await inspectUploadFile(file);
  if (!IMAGE_TYPES.has(inspection.type)) {
    throw fileRefusal('not_an_image', file, 'only PNG, JPEG and GIF images can be attached');
  }
  if (inspection.size > MAX_UPLOAD_ATTACHMENT_BYTES) {
    throw fileRefusal('file_too_large', file, `files over ${MAX_UPLOAD_ATTACHMENT_BYTES} bytes cannot be attached`);
  }
  const content = await readFile(inspection.resolved_path);
  // The bytes sent must be the bytes checked: a file changed after inspection is refused.
  if (content.length !== inspection.size || createHash('sha256').update(content).digest('hex') !== inspection.sha256) {
    throw fileRefusal('file_changed', file, 'the file changed while it was being checked');
  }
  return { filename: inspection.name, mimeType: inspection.type, content };
}
