import { beforeEach, describe, expect, it, vi } from "vitest";
import { docClient, TABLE_NAME } from "../scripts/dynamodb/legacy/dynamodb";
import {
  orderKeys,
  scheduleKeys,
  stripDynamoKeys,
  userKeys,
} from "../scripts/dynamodb/legacy/dynamoKeys";
import {
  batchWriteAll,
  BatchWriteRequest,
  decodeCursor,
  encodeCursor,
} from "../scripts/dynamodb/legacy/baseRepository";

describe("dynamoKeys", () => {
  it("builds deterministic keys and strips internal attributes", () => {
    const uKeys = userKeys("u1", "admin", "2026-12-07T00:00:00.000Z");
    expect(uKeys.PK).toBe("USER#u1");
    expect(uKeys.SK).toBe("PROFILE");
    expect(uKeys.GSI1PK).toBe("ENTITY#USER");
    expect(uKeys.GSI2PK).toBe("ROLE#admin");

    const oKeys = orderKeys("o1", "u1", "in-progress", "2026-12-07T01:00:00.000Z");
    expect(oKeys.GSI1PK).toBe("USER_ORDERS#u1");
    expect(oKeys.GSI2PK).toBe("ORDER_STATUS#in-progress");
    expect(oKeys.GSI3PK).toBe("ENTITY#ORDER");

    const sKeys = scheduleKeys("2026-12-08", "morning", "o1", "pending");
    expect(sKeys.PK).toBe("SCHEDULE#2026-12-08#morning");
    expect(sKeys.GSI1PK).toBe("SCHEDULE_STATUS#2026-12-08#morning#pending");
    expect(sKeys.GSI2PK).toBe("ORDER_SCHEDULES#o1");

    const stripped = stripDynamoKeys<{ uid: string; name: string }>({
      ...uKeys,
      uid: "u1",
      name: "Alice",
    });
    expect(stripped).toEqual({ uid: "u1", name: "Alice" });
  });

  it("round-trips pagination cursors", () => {
    const key = { PK: "ORDER#1", SK: "METADATA", GSI1PK: "USER_ORDERS#u1" };
    const encoded = encodeCursor(key);
    expect(encoded).toBeTruthy();
    expect(decodeCursor(encoded)).toEqual(key);
    expect(decodeCursor("not-valid-base64-json")).toBeUndefined();
  });
});

describe("batchWriteAll", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("chunks requests into 25-item batches and retries UnprocessedItems", async () => {
    const requests: BatchWriteRequest[] = Array.from({ length: 53 }, (_, i) => ({
      PutRequest: {
        Item: {
          PK: `ITEM#${i}`,
          SK: "METADATA",
          index: i,
        },
      },
    }));

    const sendSpy = vi
      .spyOn(docClient, "send")
      .mockResolvedValueOnce({
        UnprocessedItems: {
          [TABLE_NAME]: [requests[0]],
        },
      } as never)
      .mockResolvedValue({
        UnprocessedItems: {},
      } as never);

    await batchWriteAll(requests);

    // 53 items = 3 chunks (25, 25, 3) + 1 retry for UnprocessedItems = 4 calls
    expect(sendSpy).toHaveBeenCalledTimes(4);
    const firstCallInput = sendSpy.mock.calls[0][0].input as {
      RequestItems: Record<string, BatchWriteRequest[]>;
    };
    expect(firstCallInput.RequestItems[TABLE_NAME]).toHaveLength(25);
  });
});
