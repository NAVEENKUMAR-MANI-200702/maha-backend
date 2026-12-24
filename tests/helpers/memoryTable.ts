import { MongoServerError } from "mongodb";
import { vi } from "vitest";
import * as mongo from "../../src/config/mongodb";
import { mockMongoFromLegacyFixtures } from "./mongoStore";

// An in-memory stand-in for the database, on top of the fixture bridge in mongoStore.ts.
// Nothing leaves the process. It adds what safe order saving needs: a record of every
// write, all-or-nothing transactions, and hooks to let "another request" write in between
// or to make a write fail. The bridge cannot show a real clash of two transactions; the
// local tests (tests/local) do that on a real MongoDB.

export type Item = Record<string, any>;

export interface Write {
  collection: string;
  type: "insert" | "replace" | "update" | "delete";
  filter?: Item;
  doc?: Item;
}

const keyOf = (key: { PK: string; SK: string }) => `${key.PK}|${key.SK}`;

export interface MemoryTable {
  items: Map<string, Item>;
  /** The writes of every transaction that was started, in order, failed ones included. */
  transactions: Write[][];
  /** Writes sent without a transaction (no session). */
  outside: Write[];
  /**
   * Runs before the first write of each transaction, so a test can make "another request"
   * save in between this request's read and its save. It may call services or write to
   * `items` directly. Throw to make the transaction fail.
   */
  onTransact?: (first: Write) => void | Promise<void>;
  /** Runs for every write inside a transaction. Throw to make that write fail. */
  onWrite?: (write: Write) => void;
  /** Runs after a transaction was committed. */
  afterTransact?: () => void | Promise<void>;
  put(item: Item): void;
  get(pk: string, sk?: string): Item | undefined;
  /** All stored items whose PK starts with the text. */
  where(pkPrefix: string): Item[];
  transactCount(): number;
}

/** The write conflict that is left when the driver could not solve it. */
export function busy(): MongoServerError {
  return new MongoServerError({ message: "WriteConflict", code: 112 });
}

interface Session {
  writes: Write[];
  undo: (() => void)[];
}

export function installMemoryTable(): MemoryTable {
  const items = new Map<string, Item>();
  const table: MemoryTable = {
    items,
    transactions: [],
    outside: [],
    put: (item) => void items.set(keyOf(item as any), structuredClone(item)),
    get: (pk, sk = "METADATA") => items.get(`${pk}|${sk}`),
    where: (pkPrefix) => [...items.values()].filter((item) => String(item.PK).startsWith(pkPrefix)),
    transactCount: () => table.transactions.length,
  };

  mockMongoFromLegacyFixtures(items);
  const bridge = vi.mocked(mongo.collection).getMockImplementation()!;

  async function write<T>(options: any, entry: Write, apply: () => Promise<T>): Promise<T> {
    const session = options?.session as Session | undefined;
    if (!session) {
      table.outside.push(entry);
      return apply();
    }
    if (session.writes.length === 0) await table.onTransact?.(entry);
    session.writes.push(entry);
    table.onWrite?.(entry);
    const before = new Map(items);
    const result = await apply();
    for (const key of new Set([...before.keys(), ...items.keys()])) {
      const old = before.get(key);
      if (old !== items.get(key)) {
        session.undo.push(() => void (old === undefined ? items.delete(key) : items.set(key, old)));
      }
    }
    return result;
  }

  vi.mocked(mongo.collection).mockImplementation((async (name: string) => {
    const real = (await bridge(name)) as any;
    const entry = (type: Write["type"], filter?: Item, doc?: Item): Write => ({ collection: name, type, filter, doc });
    return {
      ...real,
      insertOne: (doc: Item, options?: any) => write(options, entry("insert", undefined, doc), () => real.insertOne(doc)),
      insertMany: async (docs: Item[], options?: any) => {
        for (const doc of docs) await write(options, entry("insert", undefined, doc), () => real.insertMany([doc]));
      },
      replaceOne: (filter: Item, doc: Item, options?: any) =>
        write(options, entry("replace", filter, doc), () => real.replaceOne(filter, doc, options)),
      updateOne: (filter: Item, update: Item, options?: any) =>
        write(options, entry("update", filter, update), () => real.updateOne(filter, update)),
      updateMany: (filter: Item, update: Item, options?: any) =>
        write(options, entry("update", filter, update), () => real.updateMany(filter, update)),
      findOneAndUpdate: (filter: Item, update: Item, options?: any) =>
        write(options, entry("update", filter, update), () => real.findOneAndUpdate(filter, update)),
      deleteOne: (filter: Item, options?: any) => write(options, entry("delete", filter), () => real.deleteOne(filter)),
      deleteMany: (filter: Item, options?: any) => write(options, entry("delete", filter), () => real.deleteMany(filter)),
      bulkWrite: async (ops: any[], options?: any) => {
        for (const op of ops) {
          if (op.replaceOne) {
            const { filter, replacement } = op.replaceOne;
            await write(options, entry("replace", filter, replacement), () => real.bulkWrite([op]));
          } else if (op.deleteOne) {
            await write(options, entry("delete", op.deleteOne.filter), () => real.bulkWrite([op]));
          } else {
            throw new Error("memoryTable: unsupported bulk operation");
          }
        }
      },
    };
  }) as never);

  vi.mocked(mongo.withTransaction).mockImplementation((async (work: (session: any) => Promise<unknown>) => {
    const session: Session = { writes: [], undo: [] };
    table.transactions.push(session.writes);
    let result: unknown;
    try {
      result = await work(session);
    } catch (error) {
      for (const undo of session.undo.reverse()) undo();
      throw error;
    }
    await table.afterTransact?.();
    return result;
  }) as never);

  return table;
}
