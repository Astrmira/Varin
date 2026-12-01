import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { RuntimeAPIs } from '@varin/application-client';
import { registerRuntimeAPIs } from '@/lib/runtime-api/registry';
import { switchRuntimeEndpoint } from '@varin/application-client';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

const searchRequests: Array<Deferred<Array<{ path: string }>>> = [];
const fixtureFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
let previousFetch: typeof fetch;

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const searchFilesMock = vi.fn(() => {
  const request = createDeferred<Array<{ path: string }>>();
  searchRequests.push(request);
  return request.promise;
});

const { getFileSearch } = await import('./file-search');

const hit = (path: string) => ({
  extension: path.split('.').pop()?.toLowerCase(),
  name: path.split('/').pop() ?? path,
  path,
  relativePath: path.replace(/^\/project(?:::nested)?\/?/, ''),
});

describe('getFileSearch', () => {
  beforeEach(() => {
    previousFetch = globalThis.fetch;
    fixtureFetch.mockClear();
    // The search API is in memory, but endpoint switching also mints URL auth.
    globalThis.fetch = fixtureFetch;
    searchRequests.length = 0;
    switchRuntimeEndpoint({ apiBaseUrl: 'http://runtime-a.local', runtimeKey: 'runtime-a' });
    registerRuntimeAPIs({
      files: { search: searchFilesMock },
    } as unknown as RuntimeAPIs);
  });

  afterEach(async () => {
    // Keep the fixture boundary installed through asynchronous URL-auth minting.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      for (const [input, init] of fixtureFetch.mock.calls) {
        expect(input).toMatch(/^http:\/\/runtime-[ab]\.local\/auth\/url-token$/);
        expect(init?.method).toBe('POST');
        expect(init?.body).toBeUndefined();
        expect(Array.from(new Headers(init?.headers).entries())).toEqual([]);
        expect(init?.credentials).toBe('include');
      }
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test('does not let a stale request remove a newer in-flight search', async () => {
    const stalePromise = getFileSearch().searchFiles('/project', 'foo');
    getFileSearch().invalidateDirectory('/project');
    const freshPromise = getFileSearch().searchFiles('/project', 'foo');

    searchRequests[0].resolve([{ path: '/project/stale.ts' }]);
    await stalePromise;

    const shared = getFileSearch().searchFiles('/project', 'foo');
    expect(searchRequests).toHaveLength(2);

    searchRequests[1].resolve([{ path: '/project/fresh.ts' }]);
    expect(await freshPromise).toEqual([hit('/project/fresh.ts')]);
    expect(await shared).toEqual([hit('/project/fresh.ts')]);
    expect(await getFileSearch().searchFiles('/project', 'foo')).toEqual([hit('/project/fresh.ts')]);
  });

  test('keeps directory and query separators from colliding in cache keys', async () => {
    const firstPromise = getFileSearch().searchFiles('/project::nested', 'foo');
    searchRequests[0].resolve([{ path: '/project::nested/first.ts' }]);
    await firstPromise;

    const secondPromise = getFileSearch().searchFiles('/project', 'nested::foo');
    expect(searchRequests).toHaveLength(2);

    searchRequests[1].resolve([{ path: '/project/second.ts' }]);
    expect(await secondPromise).toEqual([hit('/project/second.ts')]);
  });

  test('retires in-flight results and cached entries with the original connection', async () => {
    const firstSearch = getFileSearch().searchFiles;
    const firstPromise = firstSearch('/project', 'foo');
    const firstRejects = expect(firstPromise).rejects.toMatchObject({ name: 'AbortError' });
    switchRuntimeEndpoint({ apiBaseUrl: 'http://runtime-b.local', runtimeKey: 'runtime-b' });
    const secondPromise = getFileSearch().searchFiles('/project', 'foo');
    expect(searchRequests).toHaveLength(2);

    searchRequests[1].resolve([{ path: '/project/runtime-b.ts' }]);
    expect(await secondPromise).toEqual([hit('/project/runtime-b.ts')]);
    searchRequests[0].resolve([{ path: '/project/runtime-a.ts' }]);
    await firstRejects;
    await expect(firstSearch('/project', 'foo')).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getFileSearch().searchFiles('/project', 'foo')).toEqual([hit('/project/runtime-b.ts')]);
    switchRuntimeEndpoint({ apiBaseUrl: 'http://runtime-b.local', runtimeKey: 'runtime-b' });
    const reconnected = getFileSearch().searchFiles('/project', 'foo');
    expect(searchRequests).toHaveLength(3);
    searchRequests[2].resolve([{ path: '/project/current.ts' }]);
    expect(await reconnected).toEqual([hit('/project/current.ts')]);
  });
});

afterAll(() => registerRuntimeAPIs(null));
