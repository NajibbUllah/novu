import { Injectable } from '@nestjs/common';
import { NotificationTemplateEntity, SubscriberEntity } from '@novu/dal';
import { DiscoverWorkflowOutput } from '@novu/framework/internal';
import {
  ContextPayload,
  FeatureFlagsKeysEnum,
  ISubscribersDefine,
  ITenantDefine,
  ResourceEnum,
  StatelessControls,
  SubscriberSourceEnum,
  TriggerOverrides,
  TriggerRequestCategoryEnum,
} from '@novu/shared';
import _ from 'lodash';

import { IProcessSubscriberBulkJobDto, SubscriberTopicPreference } from '../../dtos';
import { PinoLogger } from '../../logging';
import { buildUsageKey, CacheService } from '../../services/cache';
import { FeatureFlagsService } from '../../services/feature-flags';
import { SubscriberProcessQueueService } from '../../services/queues/subscriber-process-queue.service';
import {
  AttachmentReferenceContext,
  AttachmentReferenceService,
} from '../../services/storage/attachment-reference.service';
import { mapSubscribersToJobs } from '../../utils/subscribers.utils';

export type BaseTriggerCommand = {
  environmentId: string;
  organizationId: string;
  userId: string;
  transactionId: string;
  // TODO: remove optional flag after all the workers are migrated to use requestId NV-6475
  requestId?: string;
  identifier: string;
  // biome-ignore lint/suspicious/noExplicitAny: the trigger payload is arbitrary customer JSON
  payload: any;
  overrides: TriggerOverrides;
  _agentId?: string | null;
  template: NotificationTemplateEntity;
  actor?: SubscriberEntity | undefined;
  contextKeys: string[];
  context?: ContextPayload;
  tenant: ITenantDefine | null;
  requestCategory?: TriggerRequestCategoryEnum;
  controls?: StatelessControls;
  bridgeUrl?: string;
  bridgeWorkflow?: DiscoverWorkflowOutput;
};

@Injectable()
export abstract class TriggerBase {
  constructor(
    protected subscriberProcessQueueService: SubscriberProcessQueueService,
    protected cacheService: CacheService,
    protected featureFlagsService: FeatureFlagsService,
    protected logger: PinoLogger,
    protected queueChunkSize: number = 100,
    protected attachmentReferences?: AttachmentReferenceService
  ) {}

  /*
   * A trigger stores each attachment once and every subscriber reads that file.
   * The fan-out holds a reference while it runs, so the files are not deleted
   * between two batches; release it when the fan-out ends, also on failure.
   */
  protected async holdAttachments(command: BaseTriggerCommand): Promise<void> {
    await this.attachmentReferences?.acquire(this.getAttachmentReferenceContext(command));
  }

  protected async releaseAttachmentsHold(command: BaseTriggerCommand): Promise<void> {
    await this.attachmentReferences?.release(this.getAttachmentReferenceContext(command));
  }

  private getAttachmentReferenceContext(
    command: Pick<BaseTriggerCommand, 'environmentId' | 'transactionId' | 'payload'>
  ): AttachmentReferenceContext {
    return {
      environmentId: command.environmentId,
      transactionId: command.transactionId,
      attachments: command.payload?.attachments,
    };
  }

  protected async subscriberProcessQueueAddBulk(jobs: IProcessSubscriberBulkJobDto[]) {
    return await Promise.all(
      _.chunk(jobs, this.queueChunkSize).map(async (chunk: IProcessSubscriberBulkJobDto[]) => {
        try {
          await this.subscriberProcessQueueService.addBulk(chunk);
        } catch (error) {
          this.logger.warn({ err: error }, 'Failed to add jobs to queue');
          // These subscribers will never run, so their attachment references never settle on their own.
          await this.attachmentReferences?.release(this.getAttachmentReferenceContext(chunk[0].data), chunk.length);
        }

        if (!chunk[0].data.incrementUsageInWorker) {
          await this.incrementUsageCounter(chunk);
        }
      })
    );
  }

  // Transitional: remove with IS_USAGE_COUNTER_WORKER_INCREMENT_ENABLED (NV-8853).
  private async incrementUsageCounter(chunk: IProcessSubscriberBulkJobDto[]) {
    try {
      await this.cacheService.incrIfExistsAtomic(
        buildUsageKey({
          _organizationId: chunk[0].data.organizationId,
          resourceType: ResourceEnum.EVENTS,
        }),
        chunk.length
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'Failed to increment usage counter');
    }
  }

  protected async sendToProcessSubscriberService(
    command: BaseTriggerCommand,
    subscribers:
      | {
          subscriberId: string;
          topics?: Array<SubscriberTopicPreference>;
        }[]
      | ISubscribersDefine[],
    subscriberSource: SubscriberSourceEnum
  ) {
    if (subscribers.length === 0) {
      return;
    }

    const incrementUsageInWorker = await this.shouldIncrementUsageInWorker(command.organizationId);

    const jobs = mapSubscribersToJobs(subscriberSource, subscribers, command);

    if (incrementUsageInWorker) {
      for (const job of jobs) {
        job.data.incrementUsageInWorker = true;
      }
    }

    // Counted before queueing, so a subscriber that finishes fast cannot release a reference that was never added.
    await this.attachmentReferences?.acquire(this.getAttachmentReferenceContext(command), jobs.length);

    return await this.subscriberProcessQueueAddBulk(jobs);
  }

  // A flag provider outage must not fail the trigger; `false` keeps the API-side counter path.
  private async shouldIncrementUsageInWorker(organizationId: string): Promise<boolean> {
    try {
      return await this.featureFlagsService.getFlag({
        key: FeatureFlagsKeysEnum.IS_USAGE_COUNTER_WORKER_INCREMENT_ENABLED,
        defaultValue: false,
        organization: { _id: organizationId },
      });
    } catch (error) {
      this.logger.warn({ err: error }, 'Failed to read the worker usage increment flag, using the API-side counter');

      return false;
    }
  }
}
