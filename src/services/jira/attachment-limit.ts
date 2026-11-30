/** Largest attachment `getAttachmentContent` will download and return as base64 (5 MiB); bigger ones come back as metadata only. */
export const MAX_INLINE_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** Largest local file `jira_add_attachment` will upload (10 MiB); a file of exactly this size is accepted. */
export const MAX_UPLOAD_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Most files one `jira_add_attachment` call can upload. */
export const MAX_UPLOAD_ATTACHMENT_FILES = 10;
