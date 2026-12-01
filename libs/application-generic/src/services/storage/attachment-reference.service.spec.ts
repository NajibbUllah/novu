import { CacheService } from '../cache';
import { AttachmentReferenceContext, AttachmentReferenceService } from './attachment-reference.service';
import { StorageService } from './storage.service';

/**
 * In-memory stand-in for the two Redis scripts, so the reference counting can
 * be exercised without a Redis server. It follows the scripts' contract: add
 * returns the new count; settle returns -1 for a token that already settled.
 */
class FakeReferenceCache {
  enabled = true;
  readonly counts = new Map<string, number>();
  readonly settled = new Map<string, Set<string>>();

  cacheEnabled(): boolean {
    return this.enabled;
  }

  async eval(script: string, keys: string[], args: (string | number)[]): Promise<number> {
    const [countKey, settledKey] = keys;

    if (script.includes('SADD')) {
      const tokens = this.settled.get(settledKey) ?? new Set<string>();
      if (tokens.has(String(args[0]))) {
        return -1;
      }
      tokens.add(String(args[0]));
      this.settled.set(settledKey, tokens);

      return this.add(countKey, -1);
    }

    return this.add(countKey, Number(args[0]));
  }

  async del(keys: string[]): Promise<number> {
    for (const key of keys) {
      this.counts.delete(key);
      this.settled.delete(key);
    }

    return keys.length;
  }

  private add(key: string, delta: number): number {
    const count = (this.counts.get(key) ?? 0) + delta;
    this.counts.set(key, count);

    return count;
  }
}

const context: AttachmentReferenceContext = {
  environmentId: 'environment-id',
  transactionId: 'transaction-id',
  attachments: [{ storagePath: 'org/env/a/logo.png' }, { storagePath: 'org/env/b/report.pdf' }],
};

describe('AttachmentReferenceService', () => {
  let cache: FakeReferenceCache;
  let deleteFile: ReturnType<typeof vi.fn>;
  let logger: { setContext: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  let service: AttachmentReferenceService;

  beforeEach(() => {
    cache = new FakeReferenceCache();
    deleteFile = vi.fn().mockResolvedValue(undefined);
    logger = { setContext: vi.fn(), warn: vi.fn() };
    service = new AttachmentReferenceService(
      cache as unknown as CacheService,
      { deleteFile } as unknown as StorageService,
      logger as never
    );
  });

  /** A topic trigger: hold, queue `subscribers` subscribers, release the hold. */
  async function fanOut(subscribers: number) {
    await service.acquire(context);
    await service.acquire(context, subscribers);
    await service.release(context);
  }

  it('keeps the files until the last subscriber settles', async () => {
    await fanOut(3);

    await service.settle(context, 'notification:1');
    await service.settle(context, 'notification:2');
    expect(deleteFile).not.toHaveBeenCalled();

    await service.settle(context, 'notification:3');
    expect(deleteFile).toHaveBeenCalledTimes(2);
    expect(deleteFile).toHaveBeenCalledWith('org/env/a/logo.png');
    expect(deleteFile).toHaveBeenCalledWith('org/env/b/report.pdf');
  });

  it('keeps the files between two batches even when the first batch already finished', async () => {
    await service.acquire(context);
    await service.acquire(context, 2);
    await service.settle(context, 'notification:1');
    await service.settle(context, 'notification:2');

    expect(deleteFile).not.toHaveBeenCalled();

    await service.acquire(context, 1);
    await service.release(context);
    expect(deleteFile).not.toHaveBeenCalled();

    await service.settle(context, 'notification:3');
    expect(deleteFile).toHaveBeenCalledTimes(2);
  });

  it('deletes the files when the fan-out ends after every subscriber already settled', async () => {
    await service.acquire(context);
    await service.acquire(context, 2);
    await service.settle(context, 'notification:1');
    await service.settle(context, 'notification:2');

    await service.release(context);

    expect(deleteFile).toHaveBeenCalledTimes(2);
  });

  it('counts a token only once, so a chain reaching two end paths cannot release twice', async () => {
    await fanOut(2);

    await service.settle(context, 'notification:1');
    await service.settle(context, 'notification:1');

    expect(deleteFile).not.toHaveBeenCalled();

    await service.settle(context, 'notification:2');
    expect(deleteFile).toHaveBeenCalledTimes(2);
  });

  it('releases the references of a batch that failed to queue', async () => {
    await service.acquire(context);
    await service.acquire(context, 2);
    await service.release(context, 2);
    await service.release(context);

    expect(deleteFile).toHaveBeenCalledTimes(2);
  });

  it('removes the reference keys once the files are deleted', async () => {
    await fanOut(1);
    await service.settle(context, 'notification:1');

    expect(cache.counts.size).toBe(0);
    expect(cache.settled.size).toBe(0);
  });

  it('does nothing for a trigger without stored attachments', async () => {
    const withoutAttachments = { ...context, attachments: [] };
    const evalSpy = vi.spyOn(cache, 'eval');

    await service.acquire(withoutAttachments);
    await service.settle(withoutAttachments, 'notification:1');
    await service.release(withoutAttachments);

    expect(evalSpy).not.toHaveBeenCalled();
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('keeps the files when the cache is unavailable', async () => {
    cache.enabled = false;

    await fanOut(1);
    await service.settle(context, 'notification:1');

    expect(deleteFile).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('keeps the files when a cache script fails', async () => {
    vi.spyOn(cache, 'eval').mockRejectedValue(new Error('redis is down'));

    await fanOut(1);
    await service.settle(context, 'notification:1');

    expect(deleteFile).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('keeps deleting the other files when one delete fails', async () => {
    deleteFile.mockRejectedValueOnce(new Error('storage is unavailable'));

    await fanOut(1);
    await service.settle(context, 'notification:1');

    expect(deleteFile).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
