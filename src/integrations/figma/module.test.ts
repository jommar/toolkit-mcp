import { vi, describe, it, expect, beforeEach } from 'vitest';
import { ProtocolError } from '@modelcontextprotocol/server';
import { FigmaClient } from '../../services/index.js';

vi.mock('../../services/index.js', () => ({
  FigmaClient: class MockFigmaClient {},
}));

import {
  figmaGetMeHandler,
  figmaGetFileHandler,
  figmaGetNodesHandler,
  figmaGetImagesHandler,
  figmaGetCommentsHandler,
  figmaGetStylesHandler,
  figmaGetVariablesHandler,
  figmaGetVersionsHandler,
  figmaPostCommentHandler,
  figmaGetFileSchema,
  figmaGetImagesSchema,
  figmaGetNodesSchema,
  figmaPostCommentSchema,
} from './module.js';

function makeMockFigma() {
  const methods = {
    getMe: vi.fn<FigmaClient['getMe']>(),
    getFile: vi.fn<FigmaClient['getFile']>(),
    getNodes: vi.fn<FigmaClient['getNodes']>(),
    getImages: vi.fn<FigmaClient['getImages']>(),
    getComments: vi.fn<FigmaClient['getComments']>(),
    getStyles: vi.fn<FigmaClient['getStyles']>(),
    getVariables: vi.fn<FigmaClient['getVariables']>(),
    getVersions: vi.fn<FigmaClient['getVersions']>(),
    postComment: vi.fn<FigmaClient['postComment']>(),
  } satisfies Partial<FigmaClient>;
  return Object.assign(new FigmaClient(), methods);
}

type MockFigma = ReturnType<typeof makeMockFigma>;

describe('figmaGetMeHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('returns the authenticated user profile', async () => {
    const user = {
      id: 'abc123',
      email: 'user@example.com',
      handle: 'username',
      img_url: 'https://example.com/avatar.png',
    };
    mockFigma.getMe.mockResolvedValue(user);

    const handler = figmaGetMeHandler({ figma: mockFigma });
    const result = await handler({});

    expect(mockFigma.getMe).toHaveBeenCalledOnce();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual(user);
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getMe.mockRejectedValue(new Error('API error'));

    const handler = figmaGetMeHandler({ figma: mockFigma });
    await expect(handler({})).rejects.toThrow(ProtocolError);
    await expect(handler({})).rejects.toThrow('API error');
  });
});

describe('figmaGetFileHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getFile with the fileKey and passes no optional params by default', async () => {
    const file = {
      name: 'Test File',
      lastModified: '2025-01-01T00:00:00Z',
      version: '123',
      document: { children: [], id: '0:0' },
      schemaVersion: 0,
    };
    mockFigma.getFile.mockResolvedValue(file);

    const handler = figmaGetFileHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123def456' });

    // No depth given: the default depth bound is applied and the document is returned
    expect(mockFigma.getFile).toHaveBeenCalledWith('ABC123def456', { depth: 2 });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.document).toEqual(file.document);
  });

  it('keeps the requested nodes when ids is given without depth', async () => {
    const file = {
      name: 'T',
      lastModified: '',
      version: '1',
      document: { id: '0:0', children: [{ id: '1:2' }] },
      schemaVersion: 0,
    };
    mockFigma.getFile.mockResolvedValue(file);

    const handler = figmaGetFileHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123', ids: '1:2' });

    expect(mockFigma.getFile).toHaveBeenCalledWith('ABC123', { depth: 2, ids: '1:2' });
    expect(JSON.parse(result.content[0].text).document).toEqual(file.document);
  });

  it('passes optional depth/ids/geometry/version params to getFile', async () => {
    const file = { name: 'Test', lastModified: '', version: '1', document: { children: [] }, schemaVersion: 0 };
    mockFigma.getFile.mockResolvedValue(file);

    const handler = figmaGetFileHandler({ figma: mockFigma });
    await handler({ fileKey: 'ABC123', depth: 2, ids: '1:2', geometry: 'paths', version: 'v123' });

    expect(mockFigma.getFile).toHaveBeenCalledWith('ABC123', {
      depth: 2,
      ids: '1:2',
      geometry: 'paths',
      version: 'v123',
    });
  });

  it('preserves document when depth is set', async () => {
    const doc = { children: [{ id: '1:2', name: 'Frame' }] };
    const file = { name: 'Test', lastModified: '', version: '1', document: doc, schemaVersion: 0 };
    mockFigma.getFile.mockResolvedValue(file);

    const handler = figmaGetFileHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123', depth: 2 });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.document).toEqual(doc);
  });

  it('rejects empty fileKey via schema validation', async () => {
    expect(() => figmaGetFileSchema.parse({ fileKey: '' })).toThrow();
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getFile.mockRejectedValue(new Error('Not found'));

    const handler = figmaGetFileHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow('Not found');
  });
});

describe('figmaGetNodesHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getNodes with fileKey and ids', async () => {
    const nodes = { nodes: { '1:2': { document: {}, schemaVersion: 0 } } };
    mockFigma.getNodes.mockResolvedValue(nodes);

    const handler = figmaGetNodesHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123', ids: '1:2,3:4' });

    expect(mockFigma.getNodes).toHaveBeenCalledWith('ABC123', '1:2,3:4', 2);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual(nodes);
  });

  it('passes an explicit depth through', async () => {
    mockFigma.getNodes.mockResolvedValue({ nodes: {} });

    const handler = figmaGetNodesHandler({ figma: mockFigma });
    await handler({ fileKey: 'ABC123', ids: '1:2', depth: 10 });

    expect(mockFigma.getNodes).toHaveBeenCalledWith('ABC123', '1:2', 10);
  });

  it('rejects empty ids via schema validation', async () => {
    expect(() => figmaGetNodesSchema.parse({ fileKey: 'ABC123', ids: '' })).toThrow();
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getNodes.mockRejectedValue(new Error('API error'));

    const handler = figmaGetNodesHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123', ids: '1:2' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123', ids: '1:2' })).rejects.toThrow('API error');
  });
});

describe('figmaGetImagesHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getImages with fileKey, ids, and defaults', async () => {
    const images = { images: { '1:2': 'https://example.com/image.png' } };
    mockFigma.getImages.mockResolvedValue(images);

    const handler = figmaGetImagesHandler({ figma: mockFigma });
    const result = await handler(figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2' }));

    expect(mockFigma.getImages).toHaveBeenCalledWith('ABC123', '1:2', 'png', 1);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual(images);
  });

  it('accepts custom format and scale', async () => {
    mockFigma.getImages.mockResolvedValue({ images: {} });

    const handler = figmaGetImagesHandler({ figma: mockFigma });
    await handler(figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2', format: 'svg' }));

    expect(mockFigma.getImages).toHaveBeenCalledWith('ABC123', '1:2', 'svg', 1);
  });

  it('rejects invalid format via enum validation', async () => {
    expect(() =>
      figmaGetImagesSchema.parse({
        fileKey: 'ABC123',
        ids: '1:2',
        format: 'gif',
      }),
    ).toThrow();
  });

  it('rejects scale outside 1-4 range', async () => {
    expect(() => figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2', scale: 5 })).toThrow();
    expect(() => figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2', scale: 0 })).toThrow();
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getImages.mockRejectedValue(new Error('API error'));

    const handler = figmaGetImagesHandler({ figma: mockFigma });
    await expect(handler(figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2' }))).rejects.toThrow(ProtocolError);
    await expect(handler(figmaGetImagesSchema.parse({ fileKey: 'ABC123', ids: '1:2' }))).rejects.toThrow('API error');
  });
});

describe('figmaGetCommentsHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getComments with fileKey and returns array', async () => {
    const comments = [
      {
        id: '1',
        message: 'Great design!',
        file_key: 'ABC123',
        user: { id: 'u1', handle: 'alice', img_url: 'https://example.com/a.png' },
        created_at: '2025-01-01T00:00:00Z',
        order_id: '3',
        client_meta: { node_id: '1:2', x: 1, y: 2 },
      },
    ];
    mockFigma.getComments.mockResolvedValue(comments);

    const handler = figmaGetCommentsHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123' });

    expect(mockFigma.getComments).toHaveBeenCalledWith('ABC123');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([
      {
        id: '1',
        message: 'Great design!',
        user: { id: 'u1', handle: 'alice' },
        created_at: '2025-01-01T00:00:00Z',
        node_id: '1:2',
      },
    ]);
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getComments.mockRejectedValue(new Error('API error'));

    const handler = figmaGetCommentsHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow('API error');
  });
});

describe('figmaGetStylesHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getStyles with fileKey and returns array', async () => {
    const styles = [
      {
        key: 'sk1',
        name: 'Primary',
        style_type: 'FILL' as const,
        description: 'Primary color',
        node_id: '9:9',
        file_key: 'ABC123',
        thumbnail_url: 'https://example.com/t.png',
        user: { id: 'u1', handle: 'alice', img_url: 'https://example.com/a.png' },
      },
    ];
    mockFigma.getStyles.mockResolvedValue(styles);

    const handler = figmaGetStylesHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123' });

    expect(mockFigma.getStyles).toHaveBeenCalledWith('ABC123');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([
      { key: 'sk1', name: 'Primary', style_type: 'FILL', description: 'Primary color', node_id: '9:9' },
    ]);
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getStyles.mockRejectedValue(new Error('API error'));

    const handler = figmaGetStylesHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow('API error');
  });
});

describe('figmaGetVariablesHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getVariables with fileKey and returns the response', async () => {
    const variablesResponse = {
      status: 200,
      meta: {
        variableCollections: {},
        variables: {},
      },
    };
    mockFigma.getVariables.mockResolvedValue(variablesResponse);

    const handler = figmaGetVariablesHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123' });

    expect(mockFigma.getVariables).toHaveBeenCalledWith('ABC123');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual(variablesResponse);
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getVariables.mockRejectedValue(new Error('API error'));

    const handler = figmaGetVariablesHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow('API error');
  });
});

describe('figmaPostCommentHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('posts a comment and returns the created comment', async () => {
    const created = {
      id: 'c1',
      message: 'Great work!',
      file_key: 'ABC123',
      user: { id: 'u1', handle: 'alice', img_url: 'https://example.com/a.png' },
      created_at: '2025-01-01T00:00:00Z',
    };
    mockFigma.postComment.mockResolvedValue(created);

    const handler = figmaPostCommentHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123', message: 'Great work!' });

    expect(mockFigma.postComment).toHaveBeenCalledWith('ABC123', 'Great work!', undefined);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual({
      id: 'c1',
      message: 'Great work!',
      user: { id: 'u1', handle: 'alice' },
      created_at: '2025-01-01T00:00:00Z',
    });
  });

  it('passes parentId for threaded replies', async () => {
    mockFigma.postComment.mockResolvedValue({
      id: 'reply1',
      message: 'Thanks!',
      file_key: 'ABC123',
      user: { id: 'u1', handle: 'alice', img_url: 'https://example.com/a.png' },
      created_at: '2025-01-01T00:00:00Z',
    });

    const handler = figmaPostCommentHandler({ figma: mockFigma });
    await handler({ fileKey: 'ABC123', message: 'Thanks!', parentId: 'c1' });

    expect(mockFigma.postComment).toHaveBeenCalledWith('ABC123', 'Thanks!', 'c1');
  });

  it('rejects empty message', async () => {
    expect(() => figmaPostCommentSchema.parse({ fileKey: 'ABC123', message: '' })).toThrow();
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.postComment.mockRejectedValue(new Error('API error'));

    const handler = figmaPostCommentHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123', message: 'Hi' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123', message: 'Hi' })).rejects.toThrow('API error');
  });
});

describe('figmaGetVersionsHandler', () => {
  let mockFigma: MockFigma;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFigma = makeMockFigma();
  });

  it('calls getVersions with fileKey and returns array', async () => {
    const versions = [
      {
        id: 'v1',
        created_at: '2025-01-01T00:00:00Z',
        label: 'v1',
        user: { id: 'u1', handle: 'alice', img_url: 'https://example.com/a.png' },
        thumbnail_url: 'https://example.com/t.png',
      },
    ];
    mockFigma.getVersions.mockResolvedValue(versions);

    const handler = figmaGetVersionsHandler({ figma: mockFigma });
    const result = await handler({ fileKey: 'ABC123' });

    expect(mockFigma.getVersions).toHaveBeenCalledWith('ABC123');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([
      { id: 'v1', created_at: '2025-01-01T00:00:00Z', label: 'v1', user: { id: 'u1', handle: 'alice' } },
    ]);
  });

  it('wraps client errors as ProtocolError', async () => {
    mockFigma.getVersions.mockRejectedValue(new Error('API error'));

    const handler = figmaGetVersionsHandler({ figma: mockFigma });
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow(ProtocolError);
    await expect(handler({ fileKey: 'ABC123' })).rejects.toThrow('API error');
  });
});
