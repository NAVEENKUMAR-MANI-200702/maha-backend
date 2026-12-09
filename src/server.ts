import { createApp } from "./app";
import { env } from "./config/env";

const app = createApp();

app.listen(env.PORT, () => {
  console.log(
    `Mahaas backend listening on port ${env.PORT} (region=${env.AWS_REGION}, table=${env.DYNAMODB_TABLE_NAME})`,
  );
});
