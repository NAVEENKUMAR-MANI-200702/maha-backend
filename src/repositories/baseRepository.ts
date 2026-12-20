import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  QueryCommandInput,
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
  UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { docClient, TABLE_NAME } from "../config/dynamodb";
import { AppError } from "../middleware/errorHandler";
import { stripDynamoKeys } from "../models/dynamoKeys";

export type DynamoKey = { PK: string; SK: string };

export type TransactItem = NonNullable<
  TransactWriteCommandInput["TransactItems"]
>[number];

export type BatchWriteRequest =
  | { PutRequest: { Item: Record<string, unknown> } }
  | { DeleteRequest: { Key: DynamoKey } };

const MAX_BATCH_WRITE = 25;
const MAX_BATCH_GET = 100;
const MAX_RETRY_ATTEMPTS = 6;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function encodeCursor(
  key?: Record<string, unknown>,
): string | null {
  if (!key) return null;
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

export function decodeCursor(
  cursor?: string | null,
): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function getItem<T>(
  key: DynamoKey,
  options: { consistent?: boolean } = {},
): Promise<T | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: key,
      ...(options.consistent ? { ConsistentRead: true } : {}),
    }),
  );
  return result.Item ? stripDynamoKeys<T>(result.Item) : null;
}

export async function getRawItem(
  key: DynamoKey,
): Promise<Record<string, unknown> | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: key,
    }),
  );
  return (result.Item as Record<string, unknown> | undefined) ?? null;
}

export async function putItem(
  item: Record<string, unknown>,
  conditionExpression?: string,
) {
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
      ...(conditionExpression ? { ConditionExpression: conditionExpression } : {}),
    }),
  );
}

export async function updateItem(
  params: Omit<UpdateCommandInput, "TableName">,
): Promise<Record<string, unknown> | null> {
  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      ...params,
    }),
  );
  return (result.Attributes as Record<string, unknown> | undefined) ?? null;
}

export async function deleteItem(key: DynamoKey) {
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: key,
    }),
  );
}

export async function queryAll<T>(
  params: Omit<QueryCommandInput, "TableName">,
  stripKeys = true,
): Promise<T[]> {
  const items: T[] = [];
  let exclusiveStartKey = params.ExclusiveStartKey;

  do {
    const response = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        ...params,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

    for (const raw of response.Items ?? []) {
      items.push(
        stripKeys
          ? stripDynamoKeys<T>(raw as Record<string, unknown>)
          : (raw as T),
      );
    }

    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return items;
}

export async function queryPage<T>(
  params: Omit<QueryCommandInput, "TableName"> & {
    cursor?: string | null;
    stripKeys?: boolean;
  },
): Promise<{ items: T[]; nextCursor: string | null; hasMore: boolean }> {
  const { cursor, stripKeys = true, ...queryParams } = params;
  const response = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      ...queryParams,
      ExclusiveStartKey: decodeCursor(cursor) ?? queryParams.ExclusiveStartKey,
    }),
  );

  const items = (response.Items ?? []).map((raw) =>
    stripKeys
      ? stripDynamoKeys<T>(raw as Record<string, unknown>)
      : (raw as T),
  );
  const nextCursor = encodeCursor(
    response.LastEvaluatedKey as Record<string, unknown> | undefined,
  );

  return {
    items,
    nextCursor,
    hasMore: Boolean(nextCursor),
  };
}

export async function batchGetAll<T>(
  keys: DynamoKey[],
  stripKeys = true,
): Promise<T[]> {
  if (keys.length === 0) return [];

  const uniqueKeys = Array.from(
    new Map(keys.map((k) => [`${k.PK}::${k.SK}`, k])).values(),
  );
  const results: T[] = [];

  for (let i = 0; i < uniqueKeys.length; i += MAX_BATCH_GET) {
    let pendingKeys: Record<string, unknown>[] = uniqueKeys.slice(
      i,
      i + MAX_BATCH_GET,
    );
    let attempt = 0;

    while (pendingKeys.length > 0) {
      const response = await docClient.send(
        new BatchGetCommand({
          RequestItems: {
            [TABLE_NAME]: {
              Keys: pendingKeys,
            },
          },
        }),
      );

      for (const raw of response.Responses?.[TABLE_NAME] ?? []) {
        results.push(
          stripKeys
            ? stripDynamoKeys<T>(raw as Record<string, unknown>)
            : (raw as T),
        );
      }

      const unprocessed = response.UnprocessedKeys?.[TABLE_NAME]?.Keys ?? [];
      if (unprocessed.length === 0) break;

      attempt += 1;
      if (attempt > MAX_RETRY_ATTEMPTS) {
        throw new Error(
          `BatchGet exceeded max retries with ${unprocessed.length} unprocessed keys`,
        );
      }
      pendingKeys = unprocessed as Record<string, unknown>[];
      await sleep(Math.min(1000, 50 * 2 ** attempt) + Math.random() * 25);
    }
  }

  return results;
}

export async function batchWriteAll(requests: BatchWriteRequest[]): Promise<void> {
  if (requests.length === 0) return;

  for (let i = 0; i < requests.length; i += MAX_BATCH_WRITE) {
    let pending = requests.slice(i, i + MAX_BATCH_WRITE);
    let attempt = 0;

    while (pending.length > 0) {
      const response = await docClient.send(
        new BatchWriteCommand({
          RequestItems: {
            [TABLE_NAME]: pending,
          },
        }),
      );

      const unprocessed = response.UnprocessedItems?.[TABLE_NAME] ?? [];
      if (unprocessed.length === 0) break;

      attempt += 1;
      if (attempt > MAX_RETRY_ATTEMPTS) {
        throw new Error(
          `BatchWrite exceeded max retries with ${unprocessed.length} unprocessed items`,
        );
      }
      pending = unprocessed as BatchWriteRequest[];
      await sleep(Math.min(1500, 50 * 2 ** attempt) + Math.random() * 30);
    }
  }
}

/** DynamoDB allows at most 100 items in one transaction. */
export const MAX_TRANSACT_ITEMS = 100;

export async function transactWrite(
  transactItems: NonNullable<TransactWriteCommandInput["TransactItems"]>,
) {
  if (transactItems.length === 0) return;
  // Every transaction passes here. Refuse before calling DynamoDB, so nothing is saved.
  if (transactItems.length > MAX_TRANSACT_ITEMS) {
    throw new AppError(
      `Too many changes in one save (${transactItems.length}, the limit is ${MAX_TRANSACT_ITEMS}).`,
      500,
      "TOO_MANY_WRITES",
    );
  }
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: transactItems,
    }),
  );
}
