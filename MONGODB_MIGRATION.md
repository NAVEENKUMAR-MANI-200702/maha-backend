# MongoDB migration

## Current execution scope

The owner clarified that existing DynamoDB data must not be migrated. The backend uses MongoDB for new application data only. Atlas connectivity and the eight real MongoDB integration tests passed, and the configured Atlas staging database has been initialized with validators and indexes. No data import was run. Previous notes below describing an absent MongoDB URI are historical. No production deployment or infrastructure deletion is authorized or executed.

The owner subsequently authorized staging deployment. The existing `mahaas-staging` stack was updated successfully to use MongoDB database `MahaStaging`. Live `/health`, `/ready` and `/api/products` checks returned HTTP 200. The existing API address and Firebase project were preserved. The deployed Lambda environment has no DynamoDB table setting and its inline IAM policy has no DynamoDB actions. The legacy DynamoDB table remains in its owning stack. Production was not deployed and no records were imported. The temporary file used to pass masked deployment parameters was removed.

## Status and branch consolidation

Implementation is in progress on `feat/mongodb-migration`. Both repositories were branched from `feat/whatsappotp-N` and merged with `feat/phonelogin-N`. Original branches remain intact. Frontend conflicts retained the API timeout and Remote Config fallback. The API repositories now use native MongoDB operations. Legacy DynamoDB helpers live under `scripts/dynamodb/legacy` and their SDKs are development dependencies. No data import, production deployment or infrastructure deletion has been executed.

Validation completed so far

- Consolidated frontend baseline passed 580 tests in 51 suites. Frontend type checking passed.
- Original backend baseline passed 161 tests. Updated backend suite passed 168 tests in 13 suites, with native MongoDB collection unit mocks and a test-only bridge for historical fixtures. No tests were disabled to obtain this result.
- Backend type checking and TypeScript build passed. There is no existing backend lint command.
- The read-only staging dry run scanned four records, accepted four and skipped zero expired records. This verifies those source record shapes only.
- `test:mongo` was attempted and failed in setup because `MONGODB_URI` is not configured. Its eight transaction integration scenarios therefore did not run. Real MongoDB behavior, full copy/resume verification, Atlas connectivity and deployment are not yet certified.

The owner selected an existing Atlas staging target and will configure `MONGODB_URI` in the ignored backend `.env`. Use a dedicated database name such as `maha_dairy_staging`. Integration tests create and drop a separate `maha_migration_test_*` database, so test credentials need privileges on that isolated database namespace. Runtime credentials should remain scoped to the application database.

## Original architecture

The Express TypeScript API uses one DynamoDB table per environment, with PK/SK and GSI1/GSI2/GSI3. Users own address, notification and session items through their partition. Orders, payments, products, phone ownership, OTPs, signup proofs and rate limits have separate keys. Recurring subscriptions are orders with `isRecurring`, embedded order items and delivery plans. Delivery slots are separately indexed adjacency records. Configuration holds location and coverage. There are no separate inventory or category entities.

Access is concentrated in nine repositories, but address review and delivery updates also construct transactions in services. Tests include API and business scenarios backed by DynamoDB mocks, plus optional DynamoDB Local tests. The mobile app communicates through the API and must never receive a database URI.

## Target architecture and implementation sequence

Use the official MongoDB Node driver. Existing plain TypeScript domain interfaces and repository boundaries make an ODM unnecessary. Use one cached MongoClient per API process or warm Lambda container, a five-connection pool, bounded checkout/connection times, primary reads, majority writes and snapshot transactions. Transactions require a replica set or Atlas. Initialization creates validators and indexes before enabling writes.

Implement repositories with native MongoDB filters and updates. Do not build an interpreter for DynamoDB expressions or retain a single-table imitation. Keep opaque pagination strings and existing string IDs. Suppress internal MongoDB fields in responses. Preserve password hashes, auth provider identities, currency amounts and relationships exactly.

| Source item | Target collection | Identity and indexes |
| --- | --- | --- |
| USER / PROFILE | users | unique uid, unique id, role/createdAt/uid |
| USER / ADDRESS | addresses | unique userId/id, userId/isDefault |
| PHONE / OWNER | phoneOwners | unique phoneNumber, uid |
| OTP / ACTIVE | otpChallenges | unique purpose/phoneNumber, expiresOn TTL |
| OTP_PROOF | otpProofs | unique tokenHash, expiresOn TTL |
| WA_MSG | whatsappMessages | unique messageId, expiresOn TTL |
| USER / SESSION | refreshSessions | unique uid/tokenHash, uid, expiresOn TTL |
| RATELIMIT | rateLimits | unique scope/identifier, expiresOn TTL |
| PRODUCT | products | unique id, createdAt/id |
| ORDER | orders | unique id, userId/orderDate/id, status/orderDate/id, orderDate/id |
| ORDER / CHANGE | orderChanges | unique orderId/id |
| SCHEDULE | deliverySlots | unique date/slot/orderId, date/slot/slotStatus/orderId, orderId/date/slot |
| PAYMENT | payments | unique id, userId/createdAt/id, createdAt/id |
| USER / NOTIF | notifications | unique userId/id, userId/createdAt/id, userId/read |
| CONFIG | configuration | unique name |

Use Date-valued `expiresOn` for TTL cleanup alongside existing numeric expiry timestamps for API semantics. Verification must reject expired records even when MongoDB has not deleted them. Store source customer, order and payment IDs as strings. Embedded address snapshots and delivery maps remain embedded. Separate address documents preserve existing approval and default-address rules.

Authentication transactions consume the exact active OTP challenge or proof, claim a unique phone owner and write the user atomically. Conditional filters must preserve maximum attempts, ownership checks and proof replay rejection. Rate limits need atomic increment/reset with concurrency retries. Order/payment mutations and address approval use transactions. Default-address changes serialize on the owning user to avoid concurrent defaults.

## Environment and local development

Configure backend-only `MONGODB_URI`, `MONGODB_DB_NAME` and optional `MONGODB_MAX_POOL_SIZE` (default 5). Database names must be distinct across development, staging and production. Never use `EXPO_PUBLIC_*` for credentials. Use TLS, dedicated database users scoped to one database and restricted network access. Credentials belong in a secret store or an ignored local environment file. MongoDB integration tests need a disposable replica set. Connection strings must not be logged.

No MongoDB URI, local mongod or Docker runtime was present during the initial audit. Live integration and cutover verification require a configured target. Driver installation and offline type checks alone do not demonstrate a successful database migration.

## Data migration utility requirements

Implemented commands from the backend directory

```powershell
npm run mongodb:setup
npm run test:mongo
npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging
npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging --apply --source-writes-frozen
npm run migrate:mongodb -- --source-table maha-stagingDb --target-db maha_dairy_staging --verify --source-writes-frozen
```

The source table and destination database must be explicit. The migration tool defaults to dry run, uses batches of 100 (configurable 1–1000), retries transient failures, verifies every written document, rejects unknown identities or unsafe numeric conversion, and stores checkpoints in the ignored `.aws-sam/mongodb-migration` directory. `--verify` performs a new source scan and compares destination collection counts, fields and primary relationships without upserting. Imports require initialized unique indexes. A production apply additionally requires a separately approved `--approved-production-migration` argument. Never add this flag without approval.

Known utility limits requiring staging validation include source TTL deletion during a scan, pre-existing orphan records from historical account deletion, and BSON numeric values outside the API's safe number range. Verification deliberately reports these rather than altering financial values or omitting records. Both source writes and automatic TTL expiry must be accounted for in a consistent backup or cutover window.

Keep DynamoDB SDK access in a standalone migration workspace, outside the application's production dependencies. Use paginated low-level scans with numeric values preserved before conversion. Transform every known entity into the target collection, stripping synthetic keys after extracting relationships. Report unknown entities and invalid records. Do not coerce money through lossy numeric conversions. Binary values and sets require explicit canonical representations.

The utility must default to dry run, require explicit source and destination names, reject production writes without a separate approval flag, use configurable batches and bounded retries, and checkpoint the last completed page only after all upserts and verification succeed. Checkpoints must bind to the source table, destination database and transformation version. Reruns must upsert by stable identity. Never delete DynamoDB records.

During a controlled write freeze, skip expired temporary records. Preserve unexpired refresh sessions and rate limits. Prefer restarting outstanding OTP/signup verification at cutover, with customer-facing retry handling, unless all active proofs and challenges can be copied and validated without a race. Verification must compare counts by entity, every identity, relationships, monetary values and canonical field digests. Exit nonzero for omissions or unresolved errors.

## Testing and acceptance

Establish consolidated baseline before replacing repositories. Backend initial baseline passed 161 tests across 12 suites. Frontend baseline results are recorded in the app's ignored `reports/mongodb-baseline-tests.log` and must be checked before proceeding.

Preserve authentication, profile completion, order schedules, address review, payment accuracy and administrative tests. Rewrite DynamoDB-specific mocks as MongoDB integration tests rather than keeping AWS command emulation. Include concurrent phone claims, proof consumption, default-address updates, rate limits, payment rollback, stale pagination, pool reuse, failed connection retry, migration resume and duplicate prevention. Run real replica-set transactions. Record actual results, including failures and tests not run.

## Cutover, backup and rollback

1. Obtain separate approval for production backup and migration operations.
2. Create and verify a restorable DynamoDB backup. Record the source table and timestamp.
3. Prepare isolated MongoDB staging and production databases, network access, TLS, validators, indexes and least-privilege users.
4. Run dry-run transformation and validate all reported records. Import into staging and run the full app flows.
5. Freeze source writes, drain in-flight requests, perform final sync and run complete reconciliation.
6. Deploy MongoDB backend only after approval. Verify auth, catalog, orders and payments. Keep source infrastructure and backups throughout the agreed rollback period.
7. Record all post-cutover MongoDB writes with a durable reconciliation mechanism before declaring rollback available. If rolling back after writes, freeze MongoDB, back it up and replay reconciled changes into DynamoDB with conditional checks and financial verification. Restore service only when counts, identities and business balances reconcile.

Changing a connection variable back is insufficient after new writes. Existing infrastructure must remain in its owning CloudFormation stack until separately approved decommissioning. A MongoDB deployment template must preserve S3, WhatsApp SSM access, Lambda and logging while omitting DynamoDB runtime permissions. Removing the table from the existing stack requires an approved retain/import procedure, never an unreviewed stack update.

## Deployment cost and capacity

Start development with an isolated replica set. Evaluate Atlas Flex for low-traffic staging and M10+ for production when granular recovery or predictable dedicated resources are required. Customer count alone cannot determine a production tier. Measure peak requests, active connections across Lambda containers, schedule document growth, query plans and recovery objectives before choosing capacity. Do not assume the free tier provides production backup guarantees.

References checked during implementation

- https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/connection-pools/
- https://www.mongodb.com/docs/atlas/manage-clusters/
- https://www.mongodb.com/docs/atlas/backup/cloud-backup/flex-cluster-backup/

## Completion criteria

This document describes the intended design. Migration is not complete until all repositories and service transactions use MongoDB, real database tests pass, the reusable data utility is verified, runtime DynamoDB dependencies are removed and cutover is separately approved. Do not infer completion from the presence of this document or the connection module.
