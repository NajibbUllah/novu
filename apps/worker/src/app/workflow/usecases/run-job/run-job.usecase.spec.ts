import {
  AttachmentReferenceService,
  CacheService,
  getEffectiveJobPayload,
  StorageHelperService,
  StorageService,
  WEBHOOK_FILTER_REQUEST_FAILED_DATA,
  WorkflowRunStatusEnum,
} from '@novu/application-generic';
import { JobEntity, JobStatusEnum, SubscriberEntity } from '@novu/dal';
import { StepTypeEnum } from '@novu/shared';
import { expect } from 'chai';
import sinon from 'sinon';
import { PartialNotificationEntity } from '../add-job/add-job.command';
import { RunJob } from './run-job.usecase';

/**
 * Structural view of the collaborators `tryQueueNextJobs` touches, so the
 * cleanup ordering can be asserted without booting the full DI graph.
 */
type RunJobTestDouble = {
  tryQueueNextJobs: (
    job: JobEntity,
    notification?: PartialNotificationEntity | null,
    hasCurrentJobError?: boolean
  ) => Promise<void>;
  jobRepository: {
    claimNextChildAsQueued: sinon.SinonStub;
    findOneAndUpdate: sinon.SinonStub;
    findOne: sinon.SinonStub;
    cancelPendingJobs: sinon.SinonStub;
  };
  stepRunV2Writer: { write: sinon.SinonStub; writeByIds: sinon.SinonStub };
  addJobUsecase: { execute: sinon.SinonStub };
  setJobAsFailed: { execute: sinon.SinonStub };
  storageHelperService: StorageHelperService;
  attachmentReferences: Pick<AttachmentReferenceService, 'settle'>;
  workflowRunService: { updateDeliveryLifecycle: sinon.SinonStub };
  stepRunRepository: { create: sinon.SinonStub; createMany: sinon.SinonStub };
  createExecutionDetails: { execute: sinon.SinonStub };
  logger: { debug: sinon.SinonStub; warn: sinon.SinonStub; error: sinon.SinonStub };
};

const ATTACHMENT_STORAGE_PATH = 'environment-id/attachment.pdf';
const PDF_BYTES = Buffer.from('%PDF-1.7 pdf-bytes');

function buildUsecase(sandbox: sinon.SinonSandbox): RunJobTestDouble {
  const usecase = Object.create(RunJob.prototype) as RunJobTestDouble;
  usecase.jobRepository = {
    claimNextChildAsQueued: sandbox.stub(),
    findOneAndUpdate: sandbox.stub().callsFake(async (query: Partial<JobEntity>) => query),
    findOne: sandbox.stub().resolves(null),
    cancelPendingJobs: sandbox.stub().resolves([]),
  };
  /*
   * Must be stubbed: `tryQueueNextJobs` calls it right after claiming a child, and a
   * TypeError there lands in the loop's catch, which re-claims the same child forever.
   */
  usecase.stepRunV2Writer = { write: sandbox.stub(), writeByIds: sandbox.stub() };
  usecase.addJobUsecase = { execute: sandbox.stub() };
  usecase.setJobAsFailed = { execute: sandbox.stub().resolves() };
  usecase.workflowRunService = { updateDeliveryLifecycle: sandbox.stub().resolves() };
  usecase.stepRunRepository = { create: sandbox.stub().resolves(), createMany: sandbox.stub().resolves() };
  usecase.createExecutionDetails = { execute: sandbox.stub().resolves() };
  usecase.logger = { debug: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };

  return usecase;
}

/** The attachment as the API persists it: uploaded to storage, `file` stripped. */
function buildStoredAttachment() {
  return { storagePath: ATTACHMENT_STORAGE_PATH, mime: 'application/pdf', name: 'attachment.pdf' };
}

function buildNotification(): PartialNotificationEntity {
  return {
    _id: 'notification-id',
    payload: { attachments: [buildStoredAttachment()] },
  } as unknown as PartialNotificationEntity;
}

function buildJob(overrides: Partial<JobEntity> = {}): JobEntity {
  return {
    _id: 'job-id',
    _environmentId: 'environment-id',
    _organizationId: 'organization-id',
    _subscriberId: 'subscriber-id',
    _notificationId: 'notification-id',
    _templateId: 'template-id',
    _userId: 'user-id',
    subscriberId: 'subscriber-id',
    identifier: 'workflow-identifier',
    type: StepTypeEnum.TRIGGER,
    transactionId: 'transaction-id',
    step: { _id: 'step-id' },
    ...overrides,
  } as unknown as JobEntity;
}

/** The chain settles its own reference: one token per notification, with the trigger's attachments. */
function assertSettledChain(settle: sinon.SinonStub, notification: PartialNotificationEntity) {
  sinon.assert.calledOnceWithExactly(
    settle,
    {
      environmentId: 'environment-id',
      transactionId: 'transaction-id',
      attachments: notification.payload.attachments,
    },
    'notification:notification-id'
  );
}

describe('RunJob - attachment cleanup ordering', () => {
  let sandbox: sinon.SinonSandbox;
  let usecase: RunJobTestDouble;
  let settle: sinon.SinonStub;
  let notification: PartialNotificationEntity;
  let triggerJob: JobEntity;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    usecase = buildUsecase(sandbox);
    settle = sandbox.stub().resolves();
    usecase.attachmentReferences = { settle };

    notification = buildNotification();
    // Payload-dedup: the executed job shares the notification's payload object,
    // onto which `getAttachments` hydrated the downloaded file.
    notification.payload.attachments[0].file = PDF_BYTES;
    triggerJob = buildJob({ payload: notification.payload });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('keeps the attachments in storage while a next job is still queued', async () => {
    const emailJob = buildJob({ _id: 'email-job-id', type: StepTypeEnum.EMAIL, payload: undefined });
    usecase.jobRepository.claimNextChildAsQueued.resolves(emailJob);
    usecase.addJobUsecase.execute.resolves({
      workflowStatus: WorkflowRunStatusEnum.PROCESSING,
      deliveryLifecycleStatus: null,
    });

    await usecase.tryQueueNextJobs(triggerJob, notification);

    sinon.assert.notCalled(settle);
  });

  it('releases the attachments once the chain has no next job', async () => {
    usecase.jobRepository.claimNextChildAsQueued.resolves(null);

    await usecase.tryQueueNextJobs(triggerJob, notification);

    assertSettledChain(settle, notification);
  });

  it('keeps the attachments when the finished job errored, so its retries still find them', async () => {
    usecase.jobRepository.claimNextChildAsQueued.resolves(null);

    await usecase.tryQueueNextJobs(triggerJob, notification, true);

    sinon.assert.notCalled(settle);
  });

  it('leaves the completed state untouched when the attachment cleanup fails', async () => {
    usecase.jobRepository.claimNextChildAsQueued.resolves(null);
    settle.rejects(new Error('storage is unavailable'));

    await usecase.tryQueueNextJobs(triggerJob, notification);

    // A second call would emit a duplicate completion trace for the same run.
    sinon.assert.calledOnce(usecase.workflowRunService.updateDeliveryLifecycle);
    sinon.assert.calledOnce(usecase.logger.warn);
  });

  it('does not write the resolved payload back onto a payload-dedup job', async () => {
    const dedupJob = buildJob({ payload: undefined });
    usecase.jobRepository.claimNextChildAsQueued.resolves(null);

    await usecase.tryQueueNextJobs(dedupJob, notification);

    assertSettledChain(settle, notification);
    expect(dedupJob.payload).to.equal(undefined);
  });

  it('releases the attachments when a failing child halts the workflow', async () => {
    const haltingJob = buildJob({
      _id: 'email-job-id',
      type: StepTypeEnum.EMAIL,
      payload: undefined,
      step: { _id: 'step-id', shouldStopOnFail: true },
    } as unknown as Partial<JobEntity>);
    usecase.jobRepository.claimNextChildAsQueued.resolves(haltingJob);
    usecase.addJobUsecase.execute.rejects(new Error('failed to add the job'));

    await usecase.tryQueueNextJobs(triggerJob, notification);

    sinon.assert.calledOnce(usecase.jobRepository.cancelPendingJobs);
    assertSettledChain(settle, notification);
  });

  it('keeps the attachments when a failing child will be retried', async () => {
    const retryingJob = buildJob({
      _id: 'email-job-id',
      type: StepTypeEnum.EMAIL,
      payload: undefined,
      step: { _id: 'step-id', shouldStopOnFail: true },
    } as unknown as Partial<JobEntity>);
    usecase.jobRepository.claimNextChildAsQueued.resolves(retryingJob);
    usecase.addJobUsecase.execute.rejects(new Error(WEBHOOK_FILTER_REQUEST_FAILED_DATA));

    await usecase.tryQueueNextJobs(triggerJob, notification);

    sinon.assert.notCalled(usecase.jobRepository.cancelPendingJobs);
    sinon.assert.notCalled(settle);
  });

  it('releases the executed job attachments when the chain ends on a skipped step', async () => {
    const skippedJob = buildJob({ _id: 'digest-job-id', type: StepTypeEnum.DIGEST, payload: undefined });
    usecase.jobRepository.claimNextChildAsQueued.onFirstCall().resolves(skippedJob).onSecondCall().resolves(null);
    usecase.addJobUsecase.execute.resolves({
      workflowStatus: null,
      deliveryLifecycleStatus: null,
      stepStatus: JobStatusEnum.SKIPPED,
    });

    await usecase.tryQueueNextJobs(triggerJob, notification);

    assertSettledChain(settle, notification);
  });
});

/** In-memory stand-in for S3, so the ordering can be replayed without object storage. */
class InMemoryStorageService {
  private readonly files = new Map<string, Buffer>();

  async uploadFile(key: string, file: Buffer): Promise<void> {
    this.files.set(key, file);
  }

  async getFile(key: string): Promise<Buffer> {
    const file = this.files.get(key);
    if (!file) {
      // StorageHelperService recognises a missing object by error name.
      const error = new Error(`File ${key} does not exist`);
      error.name = 'NonExistingFileError';
      throw error;
    }

    return file;
  }

  async deleteFile(key: string): Promise<void> {
    this.files.delete(key);
  }

  has(key: string): boolean {
    return this.files.has(key);
  }
}

/**
 * In-memory stand-in for the reference-count scripts of AttachmentReferenceService:
 * add returns the new count; settle returns -1 for a token that already settled.
 */
class InMemoryReferenceCache {
  private readonly counts = new Map<string, number>();
  private readonly settled = new Map<string, Set<string>>();

  cacheEnabled(): boolean {
    return true;
  }

  async eval(script: string, keys: string[], args: (string | number)[]): Promise<number> {
    const [countKey, settledKey] = keys;
    let delta = Number(args[0]);

    if (script.includes('SADD')) {
      const tokens = this.settled.get(settledKey) ?? new Set<string>();
      if (tokens.has(String(args[0]))) {
        return -1;
      }
      tokens.add(String(args[0]));
      this.settled.set(settledKey, tokens);
      delta = -1;
    }

    const count = (this.counts.get(countKey) ?? 0) + delta;
    this.counts.set(countKey, count);

    return count;
  }

  async del(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.counts.delete(key);
      this.settled.delete(key);
    }
  }
}

describe('RunJob - attachment lifecycle across the subscribers of one trigger', () => {
  it('keeps the shared file until the last subscriber chain ends, then removes it', async () => {
    const sandbox = sinon.createSandbox();
    const storage = new InMemoryStorageService();
    await storage.uploadFile(ATTACHMENT_STORAGE_PATH, PDF_BYTES);

    const storageHelperService = new StorageHelperService(storage as unknown as StorageService);
    const attachmentReferences = new AttachmentReferenceService(
      new InMemoryReferenceCache() as unknown as CacheService,
      storage as unknown as StorageService,
      { setContext: sandbox.stub(), warn: sandbox.stub() } as never
    );
    const usecase = buildUsecase(sandbox);
    usecase.storageHelperService = storageHelperService;
    usecase.attachmentReferences = attachmentReferences;

    // A topic trigger fans out to two subscribers that share the uploaded file.
    const references = {
      environmentId: 'environment-id',
      transactionId: 'transaction-id',
      attachments: [buildStoredAttachment()],
    };
    await attachmentReferences.acquire(references);
    await attachmentReferences.acquire(references, 2);
    await attachmentReferences.release(references);

    const firstNotification = { ...buildNotification(), _id: 'notification-a' } as PartialNotificationEntity;
    const secondNotification = { ...buildNotification(), _id: 'notification-b' } as PartialNotificationEntity;
    const firstEmailJob = buildJob({
      _id: 'email-a',
      _notificationId: 'notification-a',
      type: StepTypeEnum.EMAIL,
      payload: undefined,
    });
    const secondEmailJob = buildJob({
      _id: 'email-b',
      _notificationId: 'notification-b',
      type: StepTypeEnum.EMAIL,
      payload: undefined,
    });
    usecase.jobRepository.claimNextChildAsQueued.resolves(null);

    // The first subscriber's email is sent and its chain ends.
    firstEmailJob.payload = getEffectiveJobPayload(firstEmailJob, firstNotification);
    await storageHelperService.getAttachments(firstEmailJob.payload.attachments);
    expect(firstEmailJob.payload.attachments[0].file).to.deep.equal(PDF_BYTES);
    await usecase.tryQueueNextJobs(firstEmailJob, firstNotification);

    // The second subscriber still finds the file (it used to read an empty attachment here).
    expect(storage.has(ATTACHMENT_STORAGE_PATH)).to.equal(true);
    secondEmailJob.payload = getEffectiveJobPayload(secondEmailJob, secondNotification);
    await storageHelperService.getAttachments(secondEmailJob.payload.attachments);
    expect(secondEmailJob.payload.attachments[0].file).to.deep.equal(PDF_BYTES);

    // The last chain ends, so the file is cleaned up.
    await usecase.tryQueueNextJobs(secondEmailJob, secondNotification);
    expect(storage.has(ATTACHMENT_STORAGE_PATH)).to.equal(false);

    sandbox.restore();
  });
});

describe('RunJob - extend to subscriber schedule', () => {
  type ScheduleTestDouble = {
    shouldExtendToSubscriberSchedule: (
      job: JobEntity,
      critical: boolean,
      subscriber: SubscriberEntity | null
    ) => Promise<boolean>;
    executeBridgeJob: { execute: sinon.SinonStub };
  };

  let sandbox: sinon.SinonSandbox;
  let usecase: ScheduleTestDouble;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    usecase = Object.create(RunJob.prototype) as ScheduleTestDouble;
    usecase.executeBridgeJob = {
      execute: sandbox.stub().resolves({ outputs: { extendToSchedule: true } }),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('sends the job payload and subscriber to the bridge, so payload validation passes', async () => {
    const payload = { name: 'Novu' };
    const subscriber = { _id: 'subscriber-id', subscriberId: 'subscriber-id' } as SubscriberEntity;
    const delayJob = buildJob({ type: StepTypeEnum.DELAY, payload });

    const extend = await usecase.shouldExtendToSubscriberSchedule(delayJob, false, subscriber);

    expect(extend).to.equal(true);
    sinon.assert.calledOnce(usecase.executeBridgeJob.execute);
    const { variables } = usecase.executeBridgeJob.execute.firstCall.args[0];
    expect(variables.payload).to.equal(payload);
    expect(variables.subscriber).to.equal(subscriber);
  });

  it('leaves the subscriber out when it was not found', async () => {
    const digestJob = buildJob({ type: StepTypeEnum.DIGEST, payload: { name: 'Novu' } });

    await usecase.shouldExtendToSubscriberSchedule(digestJob, false, null);

    const { variables } = usecase.executeBridgeJob.execute.firstCall.args[0];
    expect(variables).to.not.have.property('subscriber');
  });

  it('does not call the bridge for a critical workflow', async () => {
    const delayJob = buildJob({ type: StepTypeEnum.DELAY, payload: { name: 'Novu' } });

    const extend = await usecase.shouldExtendToSubscriberSchedule(delayJob, true, null);

    expect(extend).to.equal(false);
    sinon.assert.notCalled(usecase.executeBridgeJob.execute);
  });
});
