import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { vi } from "vitest";
import { docClient, TABLE_NAME } from "../../src/config/dynamodb";

// An in-memory stand-in for the single DynamoDB table, behind docClient.send.
// Nothing leaves the process. It grew out of the table in paymentAmounts.test.ts and
// adds what safe order saving needs: conditions, all-or-nothing transactions with
// cancellation reasons, deletes, and a hook to let "another request" write in between.
//
// A condition or update expression it does not understand THROWS, so a test can never
// pass because a condition was silently ignored.

export type Item = Record<string, any>;
export type TransactItem = Record<string, any>;

type Values = Record<string, unknown>;
type Names = Record<string, string>;

const keyOf = (key: { PK: string; SK: string }) => `${key.PK}|${key.SK}`;

// ---- condition expressions -------------------------------------------------
// Grammar: expr = and (OR and)*; and = term (AND term)*;
// term = "(" expr ")" | attribute_exists(x) | attribute_not_exists(x) | x = :value

function tokenize(expression: string): string[] {
  const tokens = expression.match(/\(|\)|=|[#:]?[A-Za-z_][A-Za-z0-9_]*/g);
  const rebuilt = (tokens ?? []).join("");
  if (rebuilt !== expression.replace(/\s+/g, "")) {
    throw new Error(`memoryTable: unsupported condition "${expression}"`);
  }
  return tokens ?? [];
}

export function evaluateCondition(
  expression: string,
  item: Item | undefined,
  names: Names = {},
  values: Values = {},
): boolean {
  const tokens = tokenize(expression);
  let pos = 0;
  const fail = (): never => {
    throw new Error(`memoryTable: unsupported condition "${expression}"`);
  };
  const attributeName = (token: string) => names[token] ?? token;
  const next = () => tokens[pos++];
  const peek = () => tokens[pos];

  function parseExpr(): boolean {
    let result = parseAnd();
    while (peek() === "OR") {
      pos++;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  }
  function parseAnd(): boolean {
    let result = parseTerm();
    while (peek() === "AND") {
      pos++;
      const right = parseTerm();
      result = result && right;
    }
    return result;
  }
  function parseTerm(): boolean {
    const token = next();
    if (token === undefined) return fail();
    if (token === "(") {
      const inner = parseExpr();
      if (next() !== ")") fail();
      return inner;
    }
    if (token === "attribute_exists" || token === "attribute_not_exists") {
      if (next() !== "(") fail();
      const name = attributeName(next() ?? fail());
      if (next() !== ")") fail();
      const exists = item !== undefined && item[name] !== undefined;
      return token === "attribute_exists" ? exists : !exists;
    }
    if (peek() === "=") {
      pos++;
      const valueToken = next();
      if (valueToken === undefined || !valueToken.startsWith(":") || !(valueToken in values)) {
        return fail();
      }
      return item !== undefined && item[attributeName(token)] === values[valueToken];
    }
    return fail();
  }

  const result = parseExpr();
  if (pos !== tokens.length) fail();
  return result;
}

// ---- update expressions ----------------------------------------------------

function applySetUpdate(item: Item, expression: string, values: Values, names: Names = {}) {
  if (!/^SET\s+/i.test(expression)) {
    throw new Error(`memoryTable: unsupported update "${expression}"`);
  }
  for (const part of expression.replace(/^SET\s+/i, "").split(",")) {
    const [field, placeholder] = part.split("=").map((s) => s.trim());
    if (!placeholder || !(placeholder in values)) {
      throw new Error(`memoryTable: unsupported update "${expression}"`);
    }
    item[names[field] ?? field] = values[placeholder];
  }
}

// ---- the table -------------------------------------------------------------

export interface MemoryTable {
  items: Map<string, Item>;
  /** Every command sent, in order. */
  sent: { name: string; input: Item }[];
  /**
   * Runs before each TransactWrite is checked, so a test can make "another request"
   * save in between this request's read and its save. It may call services or write to
   * `items` directly. Throw cancelled([...]) to simulate a cancelled transaction.
   */
  onTransact?: (items: TransactItem[]) => void | Promise<void>;
  /** Same idea for a BatchWrite (a blind write of many items). */
  onBatchWrite?: () => void | Promise<void>;
  put(item: Item): void;
  get(pk: string, sk?: string): Item | undefined;
  /** All stored items whose PK starts with the text. */
  where(pkPrefix: string): Item[];
  transactCount(): number;
}

/** A TransactionCanceledException with one reason code per item, as DynamoDB sends it. */
export function cancelled(codes: string[]): TransactionCanceledException {
  return new TransactionCanceledException({
    message: "Transaction cancelled, please refer cancellation reasons for specific reasons",
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

const MAX_TRANSACT_ITEMS = 100;

export function installMemoryTable(): MemoryTable {
  const items = new Map<string, Item>();
  const table: MemoryTable = {
    items,
    sent: [],
    put: (item) => void items.set(keyOf(item as any), structuredClone(item)),
    get: (pk, sk = "METADATA") => items.get(`${pk}|${sk}`),
    where: (pkPrefix) => [...items.values()].filter((item) => String(item.PK).startsWith(pkPrefix)),
    transactCount: () => table.sent.filter((s) => s.name === "TransactWriteCommand").length,
  };

  vi.spyOn(docClient, "send").mockImplementation((async (command: any) => {
    const name = command.constructor.name as string;
    const input = command.input as Item;
    table.sent.push({ name, input });

    switch (name) {
      case "GetCommand": {
        const item = items.get(keyOf(input.Key));
        return { Item: item ? structuredClone(item) : undefined };
      }
      case "PutCommand": {
        if (
          input.ConditionExpression &&
          !evaluateCondition(
            input.ConditionExpression,
            items.get(keyOf(input.Item)),
            input.ExpressionAttributeNames,
            input.ExpressionAttributeValues,
          )
        ) {
          throw Object.assign(new Error("The conditional request failed"), {
            name: "ConditionalCheckFailedException",
          });
        }
        table.put(input.Item);
        return {};
      }
      case "DeleteCommand":
        items.delete(keyOf(input.Key));
        return {};
      case "TransactWriteCommand":
        return transact(input.TransactItems as TransactItem[]);
      case "BatchWriteCommand":
        if (table.onBatchWrite) await table.onBatchWrite();
        for (const requests of Object.values(input.RequestItems) as any[]) {
          for (const request of requests) {
            if (request.PutRequest) table.put(request.PutRequest.Item);
            if (request.DeleteRequest) items.delete(keyOf(request.DeleteRequest.Key));
          }
        }
        return { UnprocessedItems: {} };
      case "BatchGetCommand": {
        const keys = (input.RequestItems[TABLE_NAME]?.Keys ?? []) as { PK: string; SK: string }[];
        const found = keys.map((key) => items.get(keyOf(key))).filter((item): item is Item => item !== undefined);
        return { Responses: { [TABLE_NAME]: structuredClone(found) }, UnprocessedKeys: {} };
      }
      case "QueryCommand":
        return { Items: [] };
      default:
        return {};
    }
  }) as never);

  async function transact(ops: TransactItem[]) {
    if (table.onTransact) await table.onTransact(ops);

    if (ops.length > MAX_TRANSACT_ITEMS) {
      throw Object.assign(new Error("Member must have length less than or equal to 100"), {
        name: "ValidationException",
      });
    }
    const seen = new Set<string>();
    for (const op of ops) {
      const target = op.Put?.Item ?? op.Update?.Key ?? op.Delete?.Key ?? op.ConditionCheck?.Key;
      const key = keyOf(target);
      if (seen.has(key)) {
        throw Object.assign(new Error("Transaction request cannot include multiple operations on one item"), {
          name: "ValidationException",
        });
      }
      seen.add(key);
    }

    // All conditions are checked before anything is written.
    const codes = ops.map((op) => {
      const part = op.Put ?? op.Update ?? op.Delete ?? op.ConditionCheck;
      if (!part) throw new Error("memoryTable: unsupported transaction item");
      if (!part.ConditionExpression) return "None";
      const target = op.Put ? op.Put.Item : part.Key;
      return evaluateCondition(
        part.ConditionExpression,
        items.get(keyOf(target)),
        part.ExpressionAttributeNames,
        part.ExpressionAttributeValues,
      )
        ? "None"
        : "ConditionalCheckFailed";
    });
    if (codes.some((code) => code !== "None")) throw cancelled(codes);

    for (const op of ops) {
      if (op.Put) table.put(op.Put.Item);
      if (op.Delete) items.delete(keyOf(op.Delete.Key));
      if (op.Update) {
        const existing = items.get(keyOf(op.Update.Key));
        const nextItem = existing ?? { ...op.Update.Key };
        applySetUpdate(
          nextItem,
          op.Update.UpdateExpression,
          op.Update.ExpressionAttributeValues,
          op.Update.ExpressionAttributeNames,
        );
        items.set(keyOf(op.Update.Key), nextItem);
      }
    }
    return {};
  }

  return table;
}
