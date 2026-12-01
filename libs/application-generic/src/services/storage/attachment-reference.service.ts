import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { CacheService } from '../cache';
import { StorageService } from './storage.service';

/*
 * Long enough to outlive any delay or digest step that still needs the files.
 * When the keys expire first, the count can no longer reach zero, so the
 * files are kept rather than deleted early.
 */
const REFERENCE_TTL_SECONDS = 60 * 60 * 24 * 30;

// Adds `delta` to the open references of a trigger and returns the new count.
const ADD_REFERENCES_SCRIPT = `
local count = redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return count
`;

/*
 * Settles one reference, at most once per token, and returns the new count.
 * Returns -1 without touching the count when the token already settled, so a
 * chain that reaches more than one end path can never release twice.
 */
const SETTLE_REFERENCE_SCRIPT = `
if redis.call('SADD', KEYS[2], ARGV[1]) == 0 then
  return -1
end
redis.call('EXPIRE', KEYS[2], ARGV[2])
local count = redis.call('DECR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return count
`;

export type AttachmentReferenceContext = {
  environmentId: string;
  transactionId: string;
  // Only the storage path is needed: the API strips the file content after uploading it.
  attachments?: ReadonlyArray<{ storagePath?: string } | null | undefined> | null;
};

/**
 * Reference count for the attachments of one trigger.
 *
 * A trigger uploads each attachment once, and every subscriber the trigger
 * fans out to reads that same stored file. The file can only be deleted after
 * the last subscriber is done with it:
 *
 * - the fan-out holds one reference while it runs and adds one per subscriber
 *   before queueing them, so the count cannot reach zero mid fan-out;
 * - every queued subscriber settles once, when its workflow chain finishes or
 *   right away when no chain is created for it;
 * - whoever brings the count to zero deletes the files.
 *
 * Every step is a single atomic Redis script, so exactly one caller sees zero.
 * Any failure leaves the count above zero, which keeps the files instead of
 * deleting them while a subscriber may still need them.
 */
@Injectable()
export class AttachmentReferenceService {
  constructor(
    private cacheService: CacheService,
    private storageService: StorageService,
    private logger: PinoLogger
  ) {
    this.logger.setContext(this.constructor.name);
  }

  /** Adds references; called with 1 when a fan-out starts and with the size of each queued batch. */
  async acquire(context: AttachmentReferenceContext, count = 1): Promise<void> {
    if (!this.hasStoredAttachments(context) || count <= 0) {
      return;
    }

    await this.runScript(context, ADD_REFERENCES_SCRIPT, [count, REFERENCE_TTL_SECONDS]);
  }

  /** Gives back references that will never settle on their own, such as the fan-out hold or a batch that failed to queue. */
  async release(context: AttachmentReferenceContext, count = 1): Promise<void> {
    if (!this.hasStoredAttachments(context) || count <= 0) {
      return;
    }

    const remaining = await this.runScript(context, ADD_REFERENCES_SCRIPT, [-count, REFERENCE_TTL_SECONDS]);

    await this.deleteWhenUnreferenced(context, remaining);
  }

  /**
   * Settles the reference of one queued subscriber. `token` identifies it, for
   * example its notification id; settling the same token again has no effect.
   */
  async settle(context: AttachmentReferenceContext, token: string): Promise<void> {
    if (!this.hasStoredAttachments(context)) {
      return;
    }

    const remaining = await this.runScript(context, SETTLE_REFERENCE_SCRIPT, [token, REFERENCE_TTL_SECONDS], true);

    await this.deleteWhenUnreferenced(context, remaining);
  }

  private hasStoredAttachments(context: AttachmentReferenceContext): boolean {
    return Boolean(context.attachments?.some((attachment) => attachment?.storagePath));
  }

  private buildKeys(context: AttachmentReferenceContext): { countKey: string; settledKey: string } {
    // The hash tag keeps both keys in one slot, which a Lua script needs on a Redis cluster.
    const prefix = `attachment_refs:{${context.environmentId}:${context.transactionId}}`;

    return { countKey: `${prefix}:count`, settledKey: `${prefix}:settled` };
  }

  private async runScript(
    context: AttachmentReferenceContext,
    script: string,
    args: (string | number)[],
    withSettledKey = false
  ): Promise<number | null> {
    if (!this.cacheService.cacheEnabled()) {
      this.logger.warn(
        { nv: { transactionId: context.transactionId } },
        'Cache is unavailable, so the attachments of this trigger are kept instead of reference counted'
      );

      return null;
    }

    const { countKey, settledKey } = this.buildKeys(context);
    const keys = withSettledKey ? [countKey, settledKey] : [countKey];

    try {
      const result = await this.cacheService.eval<number>(script, keys, args);

      return typeof result === 'number' ? result : Number(result);
    } catch (error: unknown) {
      this.logger.warn(
        { err: error, nv: { transactionId: context.transactionId } },
        'Failed to update the attachment reference count; the attachments are kept'
      );

      return null;
    }
  }

  private async deleteWhenUnreferenced(context: AttachmentReferenceContext, remaining: number | null): Promise<void> {
    if (remaining !== 0) {
      return;
    }

    for (const attachment of context.attachments ?? []) {
      if (!attachment?.storagePath) {
        continue;
      }

      try {
        await this.storageService.deleteFile(attachment.storagePath);
      } catch (error: unknown) {
        this.logger.warn(
          { err: error, nv: { transactionId: context.transactionId } },
          'Failed to delete a trigger attachment after its last reference was settled'
        );
      }
    }

    const { countKey, settledKey } = this.buildKeys(context);

    try {
      await this.cacheService.del([countKey, settledKey]);
    } catch (error: unknown) {
      this.logger.warn(
        { err: error, nv: { transactionId: context.transactionId } },
        'Failed to remove the attachment reference keys'
      );
    }
  }
}
