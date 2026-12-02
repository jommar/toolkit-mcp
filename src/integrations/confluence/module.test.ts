import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConfluenceClient } from '../../services/index.js';

vi.mock('../../services/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/index.js')>()),
  ConfluenceClient: class MockConfluenceClient {},
}));
import {
  buildCql,
  cqlQuote,
  confluenceSearchSchema,
  confluenceGetPageSchema,
  confluenceListSpacesSchema,
  confluenceCreatePageSchema,
  confluenceUpdatePageSchema,
  confluenceSearchHandler,
  confluenceGetPageHandler,
  confluenceCreatePageHandler,
  confluenceUpdatePageHandler,
  confluenceWhoamiHandler,
  confluenceToolDescriptors,
} from './module.js';
import { ConfluenceModule } from './index.js';
import { inputJsonSchema, rawToolHandlers } from '../../__fixtures__/mcp.js';

describe('cqlQuote', () => {
  it('wraps in double quotes and escapes " and \\', () => {
    expect(cqlQuote('plain')).toBe('"plain"');
    expect(cqlQuote('a"b')).toBe('"a\\"b"');
    expect(cqlQuote('a\\b')).toBe('"a\\\\b"');
  });
});

describe('buildCql', () => {
  it('passes through a raw cql verbatim', () => {
    expect(buildCql({ cql: 'type = blogpost', query: 'ignored', space: 'X' })).toBe('type = blogpost');
  });

  it('builds text ~ clause from a free-text query', () => {
    expect(buildCql({ query: 'approval flow' })).toBe('text ~ "approval flow"');
  });

  it('combines space and query with AND', () => {
    expect(buildCql({ space: 'STD', query: 'x' })).toBe('space = "STD" AND text ~ "x"');
  });

  it('escapes quotes in the query so CQL is not broken', () => {
    expect(buildCql({ query: 'say "hi"' })).toBe('text ~ "say \\"hi\\""');
  });
});

describe('schemas', () => {
  it('confluenceSearchSchema requires query or cql', () => {
    expect(confluenceSearchSchema.safeParse({}).success).toBe(false);
    expect(confluenceSearchSchema.safeParse({ query: 'x' }).success).toBe(true);
    expect(confluenceSearchSchema.safeParse({ cql: 'type=page' }).success).toBe(true);
  });

  it('confluenceGetPageSchema requires id, or space + title', () => {
    expect(confluenceGetPageSchema.safeParse({}).success).toBe(false);
    expect(confluenceGetPageSchema.safeParse({ id: '1' }).success).toBe(true);
    expect(confluenceGetPageSchema.safeParse({ space: 'S' }).success).toBe(false);
    expect(confluenceGetPageSchema.safeParse({ space: 'S', title: 'T' }).success).toBe(true);
  });

  it('confluenceListSpacesSchema rejects an invalid type', () => {
    expect(confluenceListSpacesSchema.safeParse({ type: 'bogus' }).success).toBe(false);
    expect(confluenceListSpacesSchema.safeParse({ type: 'global' }).success).toBe(true);
    expect(confluenceListSpacesSchema.safeParse({}).success).toBe(true);
  });
});

describe('handlers', () => {
  it('confluence_search forwards the built (escaped) CQL to the client', async () => {
    const search = vi
      .fn<ConfluenceClient['search']>()
      .mockResolvedValue({ results: [], start: 0, limit: 25, size: 0, hasMore: false });
    const clients = { confluence: Object.assign(new ConfluenceClient(), { search }) };

    await confluenceSearchHandler(clients)({ query: 'say "hi"', space: 'STD', limit: 25, start: 0 });

    expect(search).toHaveBeenCalledWith('space = "STD" AND text ~ "say \\"hi\\""', { limit: 25, start: 0 });
  });

  it('confluence_get_page raises InvalidParams when a title lookup finds nothing', async () => {
    const getPageByTitle = vi.fn<ConfluenceClient['getPageByTitle']>().mockResolvedValue(null);
    const clients = { confluence: Object.assign(new ConfluenceClient(), { getPageByTitle }) };

    await expect(
      confluenceGetPageHandler(clients)({ space: 'STD', title: 'Nope', includeStorage: false }),
    ).rejects.toThrow(/No page found/);
  });

  it('confluence_create_page passes storage body through unchanged by default', async () => {
    const createPage = vi
      .fn<ConfluenceClient['createPage']>()
      .mockResolvedValue({ id: '1', title: 'T', type: 'page', spaceKey: 'STD', url: 'https://x/1' });
    const clients = { confluence: Object.assign(new ConfluenceClient(), { createPage }) };

    const result = await confluenceCreatePageHandler(clients)({
      space: 'STD',
      title: 'T',
      body: '<p>hi</p>',
      format: 'storage',
    });

    expect(createPage).toHaveBeenCalledWith({ space: 'STD', title: 'T', body: '<p>hi</p>', parentId: undefined });
    expect(JSON.parse(result!.content[0].text as string)).toEqual({
      id: '1',
      title: 'T',
      spaceKey: 'STD',
      url: 'https://x/1',
    });
  });

  it('confluence_create_page converts markdown before sending', async () => {
    const createPage = vi
      .fn<ConfluenceClient['createPage']>()
      .mockResolvedValue({ id: '1', title: 'T', type: 'page', spaceKey: 'STD', url: 'https://x/1' });
    const clients = { confluence: Object.assign(new ConfluenceClient(), { createPage }) };

    await confluenceCreatePageHandler(clients)({ space: 'STD', title: 'T', body: '# Hi', format: 'markdown' });

    expect(createPage).toHaveBeenCalledWith({
      space: 'STD',
      title: 'T',
      body: '<h1>Hi</h1>',
      parentId: undefined,
    });
  });

  it('confluence_update_page fetches and increments the version via the client, then returns it', async () => {
    const updatePage = vi
      .fn<ConfluenceClient['updatePage']>()
      .mockResolvedValue({ id: '1', title: 'T', type: 'page', version: 4, url: 'https://x/1' });
    const clients = { confluence: Object.assign(new ConfluenceClient(), { updatePage }) };

    const result = await confluenceUpdatePageHandler(clients)({
      pageId: '1',
      body: '<p>new</p>',
      format: 'storage',
    });

    expect(updatePage).toHaveBeenCalledWith({ pageId: '1', body: '<p>new</p>', title: undefined });
    expect(JSON.parse(result!.content[0].text as string)).toEqual({
      id: '1',
      title: 'T',
      version: 4,
      url: 'https://x/1',
    });
  });

  it('confluence_update_page converts markdown before sending', async () => {
    const updatePage = vi
      .fn<ConfluenceClient['updatePage']>()
      .mockResolvedValue({ id: '1', title: 'T', type: 'page', version: 2, url: 'https://x/1' });
    const clients = { confluence: Object.assign(new ConfluenceClient(), { updatePage }) };

    await confluenceUpdatePageHandler(clients)({ pageId: '1', body: '- a\n- b', format: 'markdown' });

    expect(updatePage).toHaveBeenCalledWith({
      pageId: '1',
      body: '<ul><li>a</li><li>b</li></ul>',
      title: undefined,
    });
  });
});

describe('schemas: create/update page', () => {
  it('confluenceCreatePageSchema requires space, title, body and defaults format to storage', () => {
    expect(confluenceCreatePageSchema.safeParse({}).success).toBe(false);
    const parsed = confluenceCreatePageSchema.parse({ space: 'STD', title: 'T', body: '<p>x</p>' });
    expect(parsed.format).toBe('storage');
  });

  it('confluenceUpdatePageSchema requires pageId and body, title/format optional', () => {
    expect(confluenceUpdatePageSchema.safeParse({}).success).toBe(false);
    const parsed = confluenceUpdatePageSchema.parse({ pageId: '1', body: '<p>x</p>' });
    expect(parsed.format).toBe('storage');
  });
});

describe('confluenceWhoamiHandler', () => {
  let mockConfluence: ConfluenceClient & { whoami: ReturnType<typeof vi.fn<ConfluenceClient['whoami']>> };

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfluence = Object.assign(new ConfluenceClient(), { whoami: vi.fn<ConfluenceClient['whoami']>() });
  });

  it('returns the authenticated user', async () => {
    const user = { accountId: 'abc', displayName: 'Test User', email: 'test@example.com' };
    mockConfluence.whoami.mockResolvedValue(user);

    const handler = confluenceWhoamiHandler({ confluence: mockConfluence });
    const result = await handler({});

    expect(mockConfluence.whoami).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.content[0].text)).toEqual(user);
  });

  it('rejects with the client error message', async () => {
    mockConfluence.whoami.mockRejectedValue(new Error('API error'));

    const handler = confluenceWhoamiHandler({ confluence: mockConfluence });
    await expect(handler({})).rejects.toThrow('API error');
  });
});

describe('confluenceToolDescriptors', () => {
  it('exposes exactly the six tools with object input schemas', () => {
    const names = confluenceToolDescriptors.map((d) => d.name).sort();
    expect(names).toEqual([
      'confluence_create_page',
      'confluence_get_page',
      'confluence_list_spaces',
      'confluence_search',
      'confluence_update_page',
      'confluence_whoami',
    ]);
    for (const d of confluenceToolDescriptors) {
      expect(inputJsonSchema(d)).toMatchObject({ type: 'object' });
      expect(typeof d.description).toBe('string');
    }
  });
});

describe('ConfluenceModule handlers behind their descriptor schemas', () => {
  it('confluence_search enforces its refine before calling the client', async () => {
    const search = vi.fn<ConfluenceClient['search']>();
    const handlers = rawToolHandlers(new ConfluenceModule(), {
      confluence: Object.assign(new ConfluenceClient(), { search }),
    });

    await expect(handlers.confluence_search({})).rejects.toThrow('Provide either query or cql');
    expect(search).not.toHaveBeenCalled();
  });

  it('confluence_get_page enforces its refine before calling the client', async () => {
    const getPageById = vi.fn<ConfluenceClient['getPageById']>();
    const getPageByTitle = vi.fn<ConfluenceClient['getPageByTitle']>();
    const handlers = rawToolHandlers(new ConfluenceModule(), {
      confluence: Object.assign(new ConfluenceClient(), { getPageById, getPageByTitle }),
    });

    await expect(handlers.confluence_get_page({ space: 'STD' })).rejects.toThrow(
      'Provide either id, or both space and title',
    );
    expect(getPageById).not.toHaveBeenCalled();
    expect(getPageByTitle).not.toHaveBeenCalled();
  });

  it('confluence_search pages with the schema default limit of 25', async () => {
    const search = vi
      .fn<ConfluenceClient['search']>()
      .mockResolvedValue({ results: [], start: 0, limit: 25, size: 0, hasMore: false });
    const handlers = rawToolHandlers(new ConfluenceModule(), {
      confluence: Object.assign(new ConfluenceClient(), { search }),
    });

    await handlers.confluence_search({ query: 'x' });

    expect(search).toHaveBeenCalledWith('text ~ "x"', expect.objectContaining({ limit: 25 }));
  });
});

describe('confluenceToolDescriptors titles and annotations', () => {
  // Hint values are owned by the 82-tool table in src/integrations/index.test.ts.
  it.each(confluenceToolDescriptors.map((d) => [d.name, d] as const))(
    '%s has a title and four boolean hints',
    (_name, d) => {
      expect(typeof d.title).toBe('string');
      expect(d.title.trim()).not.toBe('');
      expect(d.title).not.toBe(d.description);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect(typeof d.annotations?.[hint]).toBe('boolean');
      }
    },
  );
});
