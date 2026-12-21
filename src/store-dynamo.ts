/**
 * The shared store on DynamoDB: one table, partition key "pk" (string), sort key "sk" (string). Versions use a
 * condition on _v, so two machines never overwrite each other's change. Credentials come from the usual AWS chain
 * (env, ~/.aws, instance role). HARNESS_DYNAMO_ENDPOINT points it at DynamoDB Local for tests.
 */
import {CreateTableCommand, DescribeTableCommand, DynamoDBClient, ResourceNotFoundException} from '@aws-sdk/client-dynamodb';
import {DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand} from '@aws-sdk/lib-dynamodb';
import {ConditionFailed, type DocStore, type Item, type ItemInput, type PutOptions, type QueryOptions} from './store';

export class DynamoDocStore implements DocStore {
  readonly db: DynamoDBDocumentClient;
  readonly raw: DynamoDBClient;
  constructor(readonly table: string, o: {region?: string; endpoint?: string; credentials?: {accessKeyId: string; secretAccessKey: string}} = {}) {
    this.raw = new DynamoDBClient({region: o.region || process.env.AWS_REGION || 'ap-south-1', ...(o.endpoint ? {endpoint: o.endpoint} : {}), ...(o.credentials ? {credentials: o.credentials} : {})});
    this.db = DynamoDBDocumentClient.from(this.raw, {marshallOptions: {removeUndefinedValues: true}});
  }

  /** Create the table (on-demand billing) if it is missing. Owner setup, not called by agents. */
  async ensureTable(): Promise<'exists' | 'created'> {
    try { await this.raw.send(new DescribeTableCommand({TableName: this.table})); return 'exists'; } catch (e) { if (!(e instanceof ResourceNotFoundException) && (e as Error).name !== 'ResourceNotFoundException') throw e; }
    await this.raw.send(new CreateTableCommand({TableName: this.table, BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{AttributeName: 'pk', AttributeType: 'S'}, {AttributeName: 'sk', AttributeType: 'S'}],
      KeySchema: [{AttributeName: 'pk', KeyType: 'HASH'}, {AttributeName: 'sk', KeyType: 'RANGE'}]}));
    for (let i = 0; i < 60; i++) {
      const d = await this.raw.send(new DescribeTableCommand({TableName: this.table}));
      if (d.Table?.TableStatus === 'ACTIVE') return 'created';
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`table ${this.table} did not become active`);
  }

  async put(item: ItemInput, opts: PutOptions = {}): Promise<Item> {
    for (;;) {
      const cur = opts.ifVersion === undefined ? await this.get(item.pk, item.sk) : undefined;
      const expect = opts.ifVersion ?? cur?._v ?? 0;
      const next = {...item, _v: expect + 1} as Item;
      try {
        await this.db.send(new PutCommand({TableName: this.table, Item: next,
          ConditionExpression: expect === 0 ? 'attribute_not_exists(pk)' : '#v = :v', ...(expect === 0 ? {} : {ExpressionAttributeNames: {'#v': '_v'}, ExpressionAttributeValues: {':v': expect}})}));
        return next;
      } catch (e) {
        if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
        if (opts.ifVersion !== undefined) throw new ConditionFailed(item.pk, item.sk, opts.ifVersion, (await this.get(item.pk, item.sk))?._v ?? 0);
        // an unconditional put raced another writer: read the new version and write over it
      }
    }
  }
  async get(pk: string, sk: string) {
    const r = await this.db.send(new GetCommand({TableName: this.table, Key: {pk, sk}, ConsistentRead: true}));
    return r.Item as Item | undefined;
  }
  async query(pk: string, o: QueryOptions = {}) {
    const out: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.db.send(new QueryCommand({TableName: this.table, ConsistentRead: true, ExclusiveStartKey: start,
        KeyConditionExpression: o.skPrefix ? 'pk = :pk AND begins_with(sk, :p)' : 'pk = :pk',
        ExpressionAttributeValues: {':pk': pk, ...(o.skPrefix ? {':p': o.skPrefix} : {})},
        ScanIndexForward: !o.reverse, ...(o.limit ? {Limit: o.limit - out.length} : {})}));
      out.push(...((r.Items ?? []) as Item[]));
      start = r.LastEvaluatedKey;
    } while (start && (!o.limit || out.length < o.limit));
    return out;
  }
  async delete(pk: string, sk: string) {
    const r = await this.db.send(new DeleteCommand({TableName: this.table, Key: {pk, sk}, ReturnValues: 'ALL_OLD'}));
    return !!r.Attributes;
  }
}
