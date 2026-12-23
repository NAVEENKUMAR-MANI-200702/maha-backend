# Delivery configuration

`maha_local.configuration.json` is the supplied MongoDB configuration export,
preserved as provided. It contains the Kalapatti hub and Coimbatore GeoJSON
delivery boundary, including its source/licence and draft labels.

The API reads the `configuration` collection in MongoDB. Adding this file alone
does not change database contents or deploy configuration.

From the backend directory:

```powershell
npm run seed:configuration
```

This validates the hub coordinates and coverage and previews the target from
the ignored `.env`, without connecting to MongoDB or writing any records.

To import into the configured non-production database:

```powershell
npm run seed:configuration -- --apply
```

The command upserts `location` and `coverage` together by `name`, preserves
existing MongoDB IDs, and records the import timestamp. Other configuration
records are unchanged. Imported document IDs and old timestamps are ignored.
Production environments and database names without a staging/development/local/
test identifier are rejected. No app rebuild or backend deployment is needed
when importing into a database already used by the API.
