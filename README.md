# Maha backend

Express and TypeScript API using MongoDB. The configured Atlas staging database is ready for fresh application data. No existing DynamoDB records will be transferred. No production deployment has been performed.

## Development

1. Install dependencies with npm ci.
2. Configure the ignored .env from .env.example. Set backend-only MONGODB_URI to a MongoDB replica set or Atlas deployment and MONGODB_DB_NAME to an isolated database.
3. Run npm run mongodb:setup with a schema-management user. The runtime user only needs CRUD privileges for the configured database.
4. Run npm run dev. Startup checks database connectivity. GET /health is liveness and GET /ready checks MongoDB connectivity.
5. Run npm run typecheck, npm run build and npm test -- --dir tests. Run npm run test:mongo for real transaction integration tests. These create and remove a uniquely named maha_migration_test_* database and require corresponding test privileges.

The official driver reuses one MongoClient with a small pool per process or warm Lambda instance. Google/Firebase authentication, WhatsApp OTP delivery and S3 profile images retain their existing APIs. Set explicit AUTH_TOKEN_SECRET and OTP_HMAC_SECRET when preserving existing sessions across cutover. Unconfigured local secrets are ephemeral.

## Backend verification and deployment

Atlas connectivity and all 26 real MongoDB integration tests passed, including permanent account linking and history preservation. The staging collection validators and indexes have been initialized. The backend runtime does not use DynamoDB. Start the API with `npm run dev` to use the configured Atlas database.

The `mahaas-staging` AWS stack now runs the MongoDB backend against `MahaStaging`. The existing API URL is `https://xd22a1c1ej.execute-api.ap-south-1.amazonaws.com`. Deployed health, MongoDB readiness and product listing checks returned HTTP 200. Firebase project configuration matches the Android app and WhatsApp remains enabled. No data was imported and no production deployment was performed.

To test the mobile app, run `npm start` from the `Mahaa` frontend directory and open the project in its compatible development build on a phone or emulator. The frontend `.env` already points to the staging URL. Backend changes require backend deployment only. Frontend JavaScript and TypeScript changes load through Metro. Rebuild the development client when native dependencies or native configuration change. Expo Go does not contain this project's native Firebase modules.

The current task uses an empty MongoDB database. Do not run the optional import commands below for this setup.

Permanent Google and phone account linking is deployed to staging. See [ACCOUNT_LINKING.md](docs/ACCOUNT_LINKING.md) for the password/WhatsApp OTP requirements, customer-history safeguards and mobile test steps. Backend unit tests (168), app tests (583) and both TypeScript checks passed. No production deployment or real WhatsApp test message was sent.

## Staging product catalog

The staging `products` collection contains the app's eight fallback sample products. Normal Cow Milk, A1 Cow Milk, A2 Cow Milk and Buffalo Milk use `isRecurringOrder: true` for subscriptions. Ghee, paneer, curd and buttermilk use `isRecurringOrder: false` for daily one-time purchases. Prices and quantity-based distance pricing were copied from the existing sample catalog and must be reviewed before live sales. Milk products use the temporary image URL supplied by the owner. Other products retain the app's default placeholders.

Run `npm run seed:products` to preview the catalog, or `npm run seed:products -- --apply` to insert missing entries in staging. Existing product IDs and later edits are preserved. No backend deployment or APK rebuild is required for catalog updates.

Read [MONGODB_MIGRATION.md](MONGODB_MIGRATION.md) for collection identities, indexes, cutover, verification and rollback.

- npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging
- npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging --apply --source-writes-frozen
- npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging --verify --source-writes-frozen

The first command is a read-only dry run. Source AWS credentials are used only by the standalone tool. Imports are idempotent and checkpointed. Migration does not delete DynamoDB data. Use an empty isolated target for verification. Restrict source writes for consistency.

`infra/template.yaml` updates the existing stack with masked MongoDB parameters while retaining its legacy table, media bucket and API address. The API role no longer has DynamoDB permissions. `infra/mongodb-template.yaml` is an alternative candidate for a separate API stack using an existing S3 media bucket and WhatsApp parameter. Keep the legacy table and backups until separately approved decommissioning. Build deployment packages with only `dist/src`, locked production dependencies and package metadata. Exclude local environment files, credentials, tests and migration tools.

Historical DynamoDB tools and infrastructure instructions are preserved in [docs/DYNAMODB_LEGACY.md](docs/DYNAMODB_LEGACY.md). The old local database scripts and tests have not been certified for the MongoDB runtime and must not be used as a MongoDB setup procedure.

## Distance price and order trust

- Distance price rule: the customer pays the base price plus a distance amount, capped at the product's highest price.
- Order trust: prices, address and approval are read from the database when an order is created, never taken from the request.

## Local development

Local development on MongoDB is documented in `docs/LOCAL_MONGODB.md` (to come).
