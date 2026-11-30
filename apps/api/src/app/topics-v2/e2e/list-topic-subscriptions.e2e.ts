import { Novu } from '@novu/api';
import { SubscriberEntity } from '@novu/dal';
import { SubscribersService, UserSession } from '@novu/testing';
import { expect } from 'chai';
import { initNovuClassSdk } from '../../shared/helpers/e2e/sdk/e2e-sdk.helper';

describe('List topic subscriptions - /v2/topics/:topicKey/subscriptions (GET) #novu-v2', async () => {
  let session: UserSession;
  let novuClient: Novu;
  let subscriber1: SubscriberEntity;
  let subscriber2: SubscriberEntity;
  let subscriber3: SubscriberEntity;
  const topicKey = `topic-key-${Date.now()}`;
  let topicId: string;

  before(async () => {
    (process.env as Record<string, string>).IS_CONTEXT_PREFERENCES_ENABLED = 'true';

    session = new UserSession();
    await session.initialize();
    novuClient = initNovuClassSdk(session);

    // Create subscribers
    const subscribersService = new SubscribersService(session.organization._id, session.environment._id);
    subscriber1 = await subscribersService.createSubscriber();
    subscriber2 = await subscribersService.createSubscriber();
    subscriber3 = await subscribersService.createSubscriber();

    // Create a topic
    const createResponse = await novuClient.topics.create({
      key: topicKey,
      name: 'Test Topic',
    });
    topicId = createResponse.result.id;

    // Add subscribers to topic
    await novuClient.topics.subscriptions.create(
      {
        subscriberIds: [subscriber1.subscriberId, subscriber2.subscriberId, subscriber3.subscriberId],
      },
      topicKey
    );
  });

  it('should list topic subscriptions with pagination', async () => {
    const response = await novuClient.topics.subscriptions.list({
      topicKey,
      limit: 2,
    });

    expect(response).to.exist;
    expect(response.result.data.length).to.equal(2);
    expect(response.result.next).to.be.a('string');
    expect(response.result.previous).to.be.null;

    // Check response structure for each subscription
    response.result.data.forEach((subscription) => {
      expect(subscription).to.have.property('id');
      expect(subscription).to.have.property('topic');
      expect(subscription).to.have.property('subscriber');
      expect(subscription.topic.id).to.equal(topicId);
      expect(subscription.topic.key).to.equal(topicKey);
    });

    // Get next page
    const nextResponse = await novuClient.topics.subscriptions.list({
      topicKey,
      limit: 2,
      after: response.result.next as string,
    });

    expect(nextResponse).to.exist;
    // We have 3 subscribers total, with 2 per page, so the second page has 1 subscriber
    const expectedSubscribersInSecondPage = 1;
    expect(nextResponse.result.data.length).to.equal(expectedSubscribersInSecondPage);
    expect(nextResponse.result.next).to.be.null;
    expect(nextResponse.result.previous).to.be.a('string');
  });

  it('should filter subscriptions by subscriberId', async () => {
    const response = await novuClient.topics.subscriptions.list({
      topicKey,
      subscriberId: subscriber1.subscriberId,
    });

    expect(response).to.exist;
    expect(response.result.data.length).to.equal(1);
    expect(response.result.data[0].subscriber.subscriberId).to.equal(subscriber1.subscriberId);
  });

  it('should return 404 for non-existent topic', async () => {
    const nonExistentKey = 'non-existent-topic-key';
    try {
      await novuClient.topics.subscriptions.list({
        topicKey: nonExistentKey,
      });
      throw new Error('Should have failed to list subscriptions for non-existent topic');
    } catch (error) {
      expect(error.statusCode).to.equal(404);
      expect(error.message).to.include(nonExistentKey);
    }
  });

  it('should return empty array for topic with no subscriptions', async () => {
    // Create a topic with no subscribers
    const emptyTopicKey = `empty-topic-${Date.now()}`;
    await novuClient.topics.create({
      key: emptyTopicKey,
      name: 'Empty Topic',
    });

    const response = await novuClient.topics.subscriptions.list({
      topicKey: emptyTopicKey,
    });

    expect(response).to.exist;
    expect(response.result.data).to.be.an('array').that.is.empty;
    expect(response.result.next).to.be.null;
    expect(response.result.previous).to.be.null;
  });

  describe('Filtering by subscriber email and name', () => {
    const searchTopicKey = `search-topic-${Date.now()}`;
    const uniq = Date.now().toString(36);
    let alice: SubscriberEntity;
    let bob: SubscriberEntity;
    let outsider: SubscriberEntity;

    const listSubscriptions = (query: Record<string, string | number>, topicKey = searchTopicKey) =>
      session.testAgent.get(`/v2/topics/${topicKey}/subscriptions`).query(query);

    before(async () => {
      const subscribersService = new SubscribersService(session.organization._id, session.environment._id);
      alice = await subscribersService.createSubscriber({
        firstName: 'Alice',
        lastName: `Search${uniq}`,
        email: `alice.${uniq}@example.com`,
      });
      bob = await subscribersService.createSubscriber({
        firstName: 'Bob',
        lastName: `Search${uniq}`,
        email: `bob.${uniq}@example.com`,
      });
      // Matches the name filter but is NOT subscribed to the topic
      outsider = await subscribersService.createSubscriber({
        firstName: 'Alice',
        lastName: `Search${uniq}`,
        email: `outsider.${uniq}@example.com`,
      });

      await novuClient.topics.subscriptions.create(
        { subscriberIds: [alice.subscriberId, bob.subscriberId] },
        searchTopicKey
      );
    });

    it('should filter by partial, case-insensitive email', async () => {
      const { body } = await listSubscriptions({ email: `ALICE.${uniq}` }).expect(200);

      expect(body.data.length).to.equal(1);
      expect(body.data[0].subscriber.subscriberId).to.equal(alice.subscriberId);
      expect(body.totalCount).to.equal(1);
    });

    it('should filter by partial, case-insensitive full name', async () => {
      const { body } = await listSubscriptions({ name: `bob search${uniq}` }).expect(200);

      expect(body.data.length).to.equal(1);
      expect(body.data[0].subscriber.subscriberId).to.equal(bob.subscriberId);
    });

    it('should only return subscribers that are subscribed to the topic', async () => {
      const { body } = await listSubscriptions({ name: `Search${uniq}` }).expect(200);

      const ids = body.data.map((sub) => sub.subscriber.subscriberId);
      expect(ids).to.have.members([alice.subscriberId, bob.subscriberId]);
      expect(ids).to.not.include(outsider.subscriberId);
    });

    it('should combine email and name with AND', async () => {
      const { body } = await listSubscriptions({ name: 'Alice', email: `bob.${uniq}` }).expect(200);

      expect(body.data).to.be.an('array').that.is.empty;
      expect(body.totalCount).to.equal(0);
    });

    it('should combine name with subscriberId', async () => {
      const match = await listSubscriptions({ name: `Search${uniq}`, subscriberId: alice.subscriberId }).expect(200);

      expect(match.body.data.length).to.equal(1);
      expect(match.body.data[0].subscriber.subscriberId).to.equal(alice.subscriberId);
      expect(match.body.totalCount).to.equal(1);

      const noMatch = await listSubscriptions({ name: 'Bob', subscriberId: alice.subscriberId }).expect(200);

      expect(noMatch.body.data).to.be.an('array').that.is.empty;
      expect(noMatch.body.totalCount).to.equal(0);
    });

    it('should combine name with contextKeys', async () => {
      const contextTopicKey = `${searchTopicKey}-context`;

      await novuClient.topics.subscriptions.create(
        { subscriberIds: [alice.subscriberId, bob.subscriberId], context: { tenant: 'org-a' } },
        contextTopicKey
      );
      await novuClient.topics.subscriptions.create(
        { subscriberIds: [alice.subscriberId], context: { tenant: 'org-b' } },
        contextTopicKey
      );

      const aliceInOrgA = await listSubscriptions(
        { name: 'Alice', contextKeys: 'tenant:org-a' },
        contextTopicKey
      ).expect(200);

      expect(aliceInOrgA.body.data.length).to.equal(1);
      expect(aliceInOrgA.body.data[0].subscriber.subscriberId).to.equal(alice.subscriberId);
      expect(aliceInOrgA.body.data[0].contextKeys).to.deep.equal(['tenant:org-a']);
      expect(aliceInOrgA.body.totalCount).to.equal(1);

      const everyoneInOrgA = await listSubscriptions(
        { name: `Search${uniq}`, contextKeys: 'tenant:org-a' },
        contextTopicKey
      ).expect(200);

      const ids = everyoneInOrgA.body.data.map((sub) => sub.subscriber.subscriberId);
      expect(ids).to.have.members([alice.subscriberId, bob.subscriberId]);
      expect(everyoneInOrgA.body.totalCount).to.equal(2);
    });

    it('should treat regex characters in the search literally', async () => {
      const { body } = await listSubscriptions({ email: '.*' }).expect(200);

      expect(body.data).to.be.an('array').that.is.empty;
    });

    it('should paginate filtered results', async () => {
      const first = await listSubscriptions({ name: `Search${uniq}`, limit: 1 }).expect(200);
      expect(first.body.data.length).to.equal(1);
      expect(first.body.next).to.be.a('string');
      expect(first.body.totalCount).to.equal(2);

      const second = await listSubscriptions({ name: `Search${uniq}`, limit: 1, after: first.body.next }).expect(200);
      expect(second.body.data.length).to.equal(1);
      expect(second.body.next).to.be.null;
      expect(second.body.totalCount).to.equal(2);

      const pagedIds = [...first.body.data, ...second.body.data].map((sub) => sub.subscriber.subscriberId);
      expect(pagedIds).to.have.members([alice.subscriberId, bob.subscriberId]);
    });
  });

  describe('Context-aware filtering', () => {
    let contextTopicKey: string;
    let sub1WithContextA: string;
    let sub2WithContextB: string;
    let sub3NoContext: string;

    before(async () => {
      contextTopicKey = `context-topic-${Date.now()}`;

      const response1 = await novuClient.topics.subscriptions.create(
        {
          subscriberIds: [subscriber1.subscriberId],
          context: { tenant: 'org-a' },
        },
        contextTopicKey
      );
      sub1WithContextA = response1.result.data[0].id;

      const response2 = await novuClient.topics.subscriptions.create(
        {
          subscriberIds: [subscriber2.subscriberId],
          context: { tenant: 'org-b' },
        },
        contextTopicKey
      );
      sub2WithContextB = response2.result.data[0].id;

      const response3 = await novuClient.topics.subscriptions.create(
        {
          subscriberIds: [subscriber3.subscriberId],
        },
        contextTopicKey
      );
      sub3NoContext = response3.result.data[0].id;
    });

    it('should filter subscriptions by exact contextKeys match', async () => {
      const response = await novuClient.topics.subscriptions.list({
        topicKey: contextTopicKey,
        contextKeys: ['tenant:org-a'],
      });

      expect(response).to.exist;
      expect(response.result.data.length).to.equal(1);
      expect(response.result.data[0].id).to.equal(sub1WithContextA);
      expect(response.result.data[0].subscriber.subscriberId).to.equal(subscriber1.subscriberId);
      expect(response.result.data[0].contextKeys).to.deep.equal(['tenant:org-a']);
    });

    it('should return all subscriptions when contextKeys not provided', async () => {
      const response = await novuClient.topics.subscriptions.list({
        topicKey: contextTopicKey,
      });

      expect(response).to.exist;
      expect(response.result.data.length).to.equal(3);

      const returnedIds = response.result.data.map((sub) => sub.id);
      expect(returnedIds).to.include.members([sub1WithContextA, sub2WithContextB, sub3NoContext]);

      const sub1 = response.result.data.find((s) => s.id === sub1WithContextA);
      const sub2 = response.result.data.find((s) => s.id === sub2WithContextB);
      const sub3 = response.result.data.find((s) => s.id === sub3NoContext);

      expect(sub1?.contextKeys).to.deep.equal(['tenant:org-a']);
      expect(sub2?.contextKeys).to.deep.equal(['tenant:org-b']);
      const sub3ContextKeys = sub3?.contextKeys;
      expect(sub3ContextKeys === undefined || (Array.isArray(sub3ContextKeys) && sub3ContextKeys.length === 0)).to.be
        .true;
    });

    it('should match exact contextKeys (order-insensitive)', async () => {
      const multiContextTopicKey = `multi-context-topic-${Date.now()}`;

      const createResponse = await novuClient.topics.subscriptions.create(
        {
          subscriberIds: [subscriber1.subscriberId],
          context: { tenant: 'org-a', project: 'proj-1' },
        },
        multiContextTopicKey
      );
      const subscriptionId = createResponse.result.data[0].id;

      const responseOrderA = await novuClient.topics.subscriptions.list({
        topicKey: multiContextTopicKey,
        contextKeys: ['project:proj-1', 'tenant:org-a'],
      });

      expect(responseOrderA.result.data.length).to.equal(1);
      expect(responseOrderA.result.data[0].id).to.equal(subscriptionId);
      expect(responseOrderA.result.data[0].contextKeys).to.have.members(['project:proj-1', 'tenant:org-a']);

      const responseOrderB = await novuClient.topics.subscriptions.list({
        topicKey: multiContextTopicKey,
        contextKeys: ['tenant:org-a', 'project:proj-1'],
      });

      expect(responseOrderB.result.data.length).to.equal(1);
      expect(responseOrderB.result.data[0].id).to.equal(subscriptionId);
      expect(responseOrderB.result.data[0].contextKeys).to.have.members(['project:proj-1', 'tenant:org-a']);

      const responsePartial = await novuClient.topics.subscriptions.list({
        topicKey: multiContextTopicKey,
        contextKeys: ['tenant:org-a'],
      });

      expect(responsePartial.result.data.length).to.equal(0);
    });
  });
});
