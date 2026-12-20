# maha-backend

Standalone Node.js + TypeScript + Express REST API backed by **AWS DynamoDB** (`ap-south-1`, Single-Table Design) serving both the Mahaas mobile app and website.

## Setup

1. Copy `.env.example` to `.env` and fill in your environment values:
   - `AWS_REGION=ap-south-1`
   - `DYNAMODB_TABLE_NAME=maha-stagingDb` (staging) or `maha-productionDb` (production)
   - `CORS_ORIGIN=*` (or comma-separated web/app origins)
   - Firebase Admin credentials (`GOOGLE_APPLICATION_CREDENTIALS=./firebase-service-account.json` or inline `FIREBASE_*` variables)
2. Install dependencies & run checks:
   ```bash
   npm install
   npm run typecheck
   npm run build
   npm test
   ```
3. Run locally:
   ```bash
   npm run dev
   ```

## Customer signup rollout

1. Deploy the API with WhatsApp configured and `AllowLegacyWhatsAppSignup=true` in SAM (the default). The equivalent environment setting is `ALLOW_LEGACY_WHATSAPP_SIGNUP`.
2. Release the app with a version higher than the previous build. New clients send and resend through `/api/auth/whatsapp`, then submit the latest challenge ID, number and code to `POST /api/auth/signup/verify-otp`. The result is a single-use proof valid for ten minutes. Only `POST /api/auth/signup/complete` with the proof and confirmed password starts a session.
3. Check new signup, an interrupted signup, existing phone login and Google mobile verification on staging. Verify that incomplete customers receive `403 PROFILE_INCOMPLETE` on both order creation endpoints. Monitor failed verification, signup completion and profile saves without logging codes, passwords or tokens.
4. After clients have migrated, use the app's `non_dismissable` minimum version setting and deploy `AllowLegacyWhatsAppSignup=false`. The old `POST /api/auth/whatsapp/verify-otp` will return `426 APP_UPDATE_REQUIRED`. Re-enable the switch if an older build must be supported again.

Existing phone-only accounts without passwords can set one in an authenticated session or use WhatsApp password recovery when signed out. No account deletion or database migration is needed.

## Run locally without AWS

Everything runs on this PC against Amazon DynamoDB Local (needs Java 17 or newer). The scripts in `scripts/local/` force a fake AWS key, the endpoint `http://127.0.0.1:8000` and a table starting with `maha-local`, and refuse to run otherwise. Never use plain `npm run dev` for this: it defaults to the staging table.

1. Download DynamoDB Local from the AWS docs page "DynamoDBLocal.DownloadingAndRunning" (the `.zip` and its `.sha256`), compare the checksum, and extract it to a folder outside the repo, for example `%LOCALAPPDATA%\dynamodb-local`. Create a `data` folder in it.
2. Start the database from that folder (it also listens on the local network, so refuse any firewall prompt):
   ```powershell
   java "-Djava.library.path=./DynamoDBLocal_lib" -Xmx256m -jar DynamoDBLocal.jar -sharedDb -dbPath ./data -port 8000 -disableTelemetry
   ```
3. In `maha-backend/`:
   ```bash
   npm run local:setup                    # creates table maha-localDb and loads sample products (safe to repeat)
   npm run dev:local                      # API on http://localhost:4000, no Firebase credentials needed
   npm run local:users                    # lists users: email, uid, role
   npm run local:users -- <email> admin   # role: user | admin | delivery-agent
   npm run local:show -- <email> [YYYY-MM-DD]  # read-only: hub point, addresses, orders, payments, schedule rows
   npm run test:local                     # database tests on a separate table, maha-localTestDb
   ```
   `local:setup` also saves a made-up hub point (latitude 13.0827, longitude 80.2707). On the Android emulator set the same GPS point with `adb emu geo fix 80.2707 13.0827` (longitude first).
   Token checks use the project ID `mahaas-development` and Google's public keys only.

## Provision DynamoDB Tables (`ap-south-1`)

```powershell
# Staging
.\infra\provision-dynamodb.ps1 -TableName maha-stagingDb -Region ap-south-1

# Production
.\infra\provision-dynamodb.ps1 -TableName maha-productionDb -Region ap-south-1
```

Or deploy serverless via AWS SAM (`infra/template.yaml`, configured for Free Tier with `PROVISIONED` capacity and `EnablePITR=false`):
```bash
npm run build
# Staging (1 RCU/WCU × 4 = 4 RCU/WCU)
sam deploy --template-file infra/template.yaml --stack-name mahaas-staging --region ap-south-1 --resolve-s3 --capabilities CAPABILITY_IAM --parameter-overrides EnvironmentName=staging TableName=maha-stagingDb ReadCapacityUnits=1 WriteCapacityUnits=1

# Production (5 RCU/WCU × 4 = 20 RCU/WCU; combined total 24/25 Free Tier)
sam deploy --template-file infra/template.yaml --stack-name mahaas-production --region ap-south-1 --resolve-s3 --capabilities CAPABILITY_IAM --parameter-overrides EnvironmentName=production TableName=maha-productionDb ReadCapacityUnits=5 WriteCapacityUnits=5
```

## Firestore → DynamoDB Migration

```bash
npm run migrate:dry-run
npm run migrate
```
