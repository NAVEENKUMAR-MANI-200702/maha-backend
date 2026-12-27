/**
 * Non-destructive migration audit & geoPoint backfill script.
 * Usage:
 *   npx tsx scripts/routes/audit-migration.ts --dry-run
 *   npx tsx scripts/routes/audit-migration.ts --apply
 */
import dotenv from "dotenv";
import { closeDatabase, collection } from "../../src/config/mongodb";
import { parseValidLatLng, toValidGeoPoint } from "../../src/utils/routeLogistics";

dotenv.config();

const APPLY = process.argv.includes("--apply");

async function main() {
  const addrCol = await collection("addresses");
  const all = await addrCol.find({}).toArray();

  let approved = 0;
  let unassigned = 0;
  let invalidCoords = 0;
  let missingGeoPoint = 0;
  let backfilled = 0;
  const dupBuckets = new Map<string, number>();

  for (const doc of all) {
    const isApproved = doc.isApproved === "approved";
    if (isApproved) approved += 1;
    if (isApproved && !doc.routeId) unassigned += 1;

    const coords = parseValidLatLng(doc.latitude, doc.longitude);
    if (!coords) {
      if (isApproved) invalidCoords += 1;
    } else {
      const bucket = `${coords.lat.toFixed(4)},${coords.lng.toFixed(4)}`;
      dupBuckets.set(bucket, (dupBuckets.get(bucket) ?? 0) + 1);
      if (!doc.geoPoint) {
        missingGeoPoint += 1;
        if (APPLY) {
          await addrCol.updateOne(
            { _id: doc._id },
            { $set: { geoPoint: toValidGeoPoint(doc.latitude, doc.longitude) } },
          );
          backfilled += 1;
        }
      }
    }
  }

  const potentialGroups = [...dupBuckets.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([roundedCoord, count]) => ({ roundedCoord, count }));

  console.log(
    JSON.stringify(
      {
        mode: APPLY ? "apply" : "dry-run",
        totalAddresses: all.length,
        approvedAddresses: approved,
        unassignedApproved: unassigned,
        invalidCoordsApproved: invalidCoords,
        missingGeoPoint,
        backfilledGeoPoints: backfilled,
        recommendedMinRoutesAt100Cap: Math.max(1, Math.ceil(Math.max(0, approved - invalidCoords) / 100)),
        potentialDeliveryGroupCandidates: potentialGroups,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error("Migration audit failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
