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
