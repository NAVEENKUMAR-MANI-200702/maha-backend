import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";

const gsi = (n: number) => ({
  IndexName: `GSI${n}`,
  KeySchema: [
    { AttributeName: `GSI${n}PK`, KeyType: "HASH" as const },
    { AttributeName: `GSI${n}SK`, KeyType: "RANGE" as const },
  ],
  Projection: { ProjectionType: "ALL" as const },
});

const attr = (name: string) => ({ AttributeName: name, AttributeType: "S" as const });

/** Creates the single table with PK/SK and GSI1-3 (as in infra/provision-dynamodb.ps1). Safe to repeat. */
export async function createLocalTable(client: DynamoDBClient, tableName: string): Promise<void> {
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: "PAY_PER_REQUEST",
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          attr("PK"),
          attr("SK"),
          attr("GSI1PK"),
          attr("GSI1SK"),
          attr("GSI2PK"),
          attr("GSI2SK"),
          attr("GSI3PK"),
          attr("GSI3SK"),
        ],
        GlobalSecondaryIndexes: [gsi(1), gsi(2), gsi(3)],
      }),
    );
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) throw error;
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const { Table } = await client.send(new DescribeTableCommand({ TableName: tableName }));
      if (Table?.TableStatus === "ACTIVE") return;
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Table ${tableName} did not become ACTIVE in time.`);
}
