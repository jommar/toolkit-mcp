import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Pass-through spy, so a test can tell whether the helper inspected (streamed) a file.
vi.mock('../../services/slack/upload-source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/slack/upload-source.js')>();
  return { ...actual, inspectUploadFile: vi.fn(actual.inspectUploadFile) };
});

import { inspectUploadFile } from '../../services/slack/upload-source.js';
import type { UploadInspection } from '../../services/slack/upload-source.js';
import { readAttachmentImage } from './attachment-upload.js';
import { GIF_BYTES, JPEG_BYTES, PNG_BYTES } from '../../services/jira/__fixtures__/images.js';

const TEN_MIB = 10 * 1024 * 1024;
const FILE_BYTES_SENTINEL = 'EXAMPLE-FILE-BYTES-SENTINEL';

let workDir: string;

beforeEach(() => {
  vi.mocked(inspectUploadFile).mockClear();
  workDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jira-attachment-upload-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  fs.rmSync(workDir, { recursive: true, force: true });
});

function writeFixture(name: string, contents: Buffer | string): string {
  const target = path.join(workDir, name);
  fs.writeFileSync(target, contents);
  return target;
}

/** A sparse file of `size` bytes whose first bytes are a PNG signature. */
function sparsePng(name: string, size: number): string {
  const target = writeFixture(name, PNG_BYTES);
  fs.truncateSync(target, size);
  return target;
}

/** Inspect for real, then let `change` alter the file before the helper reads it (check-then-read window). */
function changeAfterInspection(change: (resolvedPath: string) => void): void {
  vi.mocked(inspectUploadFile).mockImplementationOnce(async (file) => {
    const { inspectUploadFile: actual } = await vi.importActual<typeof import('../../services/slack/upload-source.js')>(
      '../../services/slack/upload-source.js',
    );
    const inspection: UploadInspection = await actual(file);
    change(inspection.resolved_path);
    return inspection;
  });
}

async function refusal(file: string): Promise<Error & { code?: string }> {
  try {
    await readAttachmentImage(file);
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error(`expected ${file} to be refused`);
}

describe('readAttachmentImage', () => {
  describe('image types', () => {
    it.each([
      ['a PNG', 'shot.png', PNG_BYTES, 'image/png'],
      ['a JPEG', 'photo.jpg', JPEG_BYTES, 'image/jpeg'],
      ['a GIF', 'anim.gif', GIF_BYTES, 'image/gif'],
      ['a PNG saved with a .txt name', 'not-text.txt', PNG_BYTES, 'image/png'],
    ])(
      'accepts %s by its first bytes and returns the basename, type and exact bytes',
      async (_label, name, bytes, mimeType) => {
        const file = writeFixture(name, bytes);

        const image = await readAttachmentImage(file);

        expect(image.filename).toBe(name);
        expect(image.mimeType).toBe(mimeType);
        expect(Buffer.from(image.content).equals(bytes)).toBe(true);
      },
    );

    it.each([
      ['a PDF', 'doc.png', Buffer.from(`%PDF-1.7\n${FILE_BYTES_SENTINEL}`, 'latin1')],
      [
        'a ZIP',
        'archive.png',
        Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(FILE_BYTES_SENTINEL)]),
      ],
      [
        'a WebP',
        'pic.webp',
        Buffer.concat([
          Buffer.from('RIFF', 'latin1'),
          Buffer.from([0x24, 0, 0, 0]),
          Buffer.from(`WEBPVP8 ${FILE_BYTES_SENTINEL}`, 'latin1'),
        ]),
      ],
      ['plain text', 'notes.png', Buffer.from(`${FILE_BYTES_SENTINEL}\n`)],
      [
        'SVG text',
        'icon.svg',
        Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><!-- ${FILE_BYTES_SENTINEL} --></svg>\n`),
      ],
      ['an empty file', 'empty.png', Buffer.alloc(0)],
    ])('refuses %s with not_an_image, naming the path and no file bytes', async (_label, name, bytes) => {
      const file = writeFixture(name, bytes);

      const error = await refusal(file);

      expect(error.code).toBe('not_an_image');
      expect(error.message).toContain(file);
      expect(error.message).not.toContain(FILE_BYTES_SENTINEL);
    });
  });

  describe('size cap', () => {
    it('refuses a file one byte over 10 MiB with file_too_large, before inspecting or reading it', async () => {
      const file = sparsePng('big.png', TEN_MIB + 1);
      const readers = [
        vi.spyOn(fs, 'readFileSync'),
        vi.spyOn(fs, 'readFile'),
        vi.spyOn(fs, 'createReadStream'),
        vi.spyOn(fsPromises, 'readFile'),
      ];
      syncBuiltinESMExports();

      const error = await refusal(file);

      expect(error.code).toBe('file_too_large');
      expect(error.message).toContain(file);
      expect(inspectUploadFile).not.toHaveBeenCalled();
      const readsOfFixture = readers
        .flatMap((spy): unknown[][] => spy.mock.calls)
        .filter(([target]) => typeof target === 'string' && target.startsWith(workDir));
      expect(readsOfFixture).toEqual([]);
    });

    it('accepts a file of exactly 10 MiB', async () => {
      const file = sparsePng('exact.png', TEN_MIB);

      const image = await readAttachmentImage(file);

      expect(image.mimeType).toBe('image/png');
      expect(image.content.length).toBe(TEN_MIB);
    });
  });

  describe('bytes read match the inspected file', () => {
    it('refuses with file_too_large, before reading, when the inspected size is over 10 MiB though stat was not', async () => {
      const file = writeFixture('grew.png', PNG_BYTES);
      vi.mocked(inspectUploadFile).mockImplementationOnce(async (target) => {
        const { inspectUploadFile: actual } = await vi.importActual<
          typeof import('../../services/slack/upload-source.js')
        >('../../services/slack/upload-source.js');
        return { ...(await actual(target)), size: TEN_MIB + 1 };
      });
      const readFileSpy = vi.spyOn(fsPromises, 'readFile');
      syncBuiltinESMExports();

      const error = await refusal(file);

      expect(error.code).toBe('file_too_large');
      expect(error.message).toContain(file);
      expect(
        readFileSpy.mock.calls.filter(([target]) => typeof target === 'string' && target.startsWith(workDir)),
      ).toEqual([]);
    });

    it('refuses with file_changed when the file grows between inspection and read', async () => {
      const file = writeFixture('growing.png', PNG_BYTES);
      changeAfterInspection((resolved) => fs.appendFileSync(resolved, FILE_BYTES_SENTINEL));

      const error = await refusal(file);

      expect(error.code).toBe('file_changed');
      expect(error.message).toContain(file);
      expect(error.message).not.toContain(FILE_BYTES_SENTINEL);
    });

    it('refuses with file_changed when the file grows past 10 MiB between inspection and read', async () => {
      const file = writeFixture('ballooning.png', PNG_BYTES);
      changeAfterInspection((resolved) => fs.truncateSync(resolved, TEN_MIB + 1));

      expect(await refusal(file)).toMatchObject({ code: 'file_changed' });
    });

    it('refuses with file_changed when same-size bytes are swapped in after inspection (sha256 mismatch)', async () => {
      const file = writeFixture('swapped.png', PNG_BYTES);
      const sameSizeOther = Buffer.alloc(PNG_BYTES.length, 0x41);
      changeAfterInspection((resolved) => fs.writeFileSync(resolved, sameSizeOther));

      const error = await refusal(file);

      expect(error.code).toBe('file_changed');
      expect(error.message).toContain(file);
    });
  });

  describe('paths', () => {
    it('refuses a relative path with path_not_absolute', async () => {
      expect(await refusal('relative/shot.png')).toMatchObject({ code: 'path_not_absolute' });
    });

    it('refuses an absolute path with no file behind it with path_not_found', async () => {
      const missing = path.join(workDir, 'missing.png');

      const error = await refusal(missing);

      expect(error.code).toBe('path_not_found');
      expect(error.message).toContain(missing);
    });

    it('refuses a directory with not_a_file', async () => {
      const dir = path.join(workDir, 'folder');
      fs.mkdirSync(dir);

      expect(await refusal(dir)).toMatchObject({ code: 'not_a_file' });
    });

    it("accepts a symlink to a PNG under the symlink's own name", async () => {
      const target = writeFixture('real-name.png', PNG_BYTES);
      const link = path.join(workDir, 'link-name.png');
      fs.symlinkSync(target, link);

      const image = await readAttachmentImage(link);

      expect(image.filename).toBe('link-name.png');
      expect(image.mimeType).toBe('image/png');
      expect(Buffer.from(image.content).equals(PNG_BYTES)).toBe(true);
    });
  });
});
