"use strict";

// Removes the leftover userPassword field from every user profile and every
// order copy it was spread into. Firebase Auth
// owns the real credential and nothing reads this copy, but profiles are publicly
// readable, so the copy is readable by anyone who looks.
//
// Needs admin credentials for the project, for example:
//   cd functions
//   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json \
//     node scripts/strip-stored-passwords.js --project treasure-chope
// That only reports. Add --apply to make the change.

const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const projectIndex = args.indexOf("--project");
const projectId = projectIndex >= 0 ? args[projectIndex + 1] : undefined;

if (!projectId || projectId.startsWith("--")) {
  console.error("Pass --project <project id>.");
  process.exit(1);
}

initializeApp({ projectId });
const db = getFirestore();

// Every place a password was copied: profiles, and the order copies and archived
// orders, which the old client filled by spreading a whole profile into them.
// Collection-group queries, because listing parents misses a subcollection whose
// parent document was never written.
async function documentsHoldingAPassword() {
  const found = [];
  const keep = (snap) => snap.docs.forEach((doc) => doc.get("userPassword") !== undefined && found.push(doc));
  keep(await db.collection("users").get());
  for (const group of ["myOrder", "orderRequest", "completedOrdersForOneRestaurant", "completedOrdersForOneUser"]) {
    keep(await db.collectionGroup(group).get());
  }
  return found;
}

async function main() {
  const affected = await documentsHoldingAPassword();
  const byKind = {};
  affected.forEach((doc) => {
    const kind = doc.ref.parent.id;
    byKind[kind] = (byKind[kind] || 0) + 1;
  });
  console.log(`${affected.length} documents still hold a password:`, byKind);
  if (!affected.length) return;

  if (!apply) {
    console.log("\nNothing changed. Run again with --apply to clear them.");
    return;
  }

  // in batches well under Firestore's limit of 500 writes
  let cleared = 0;
  for (let i = 0; i < affected.length; i += 400) {
    const batch = db.batch();
    affected.slice(i, i + 400).forEach((doc) => {
      batch.update(doc.ref, { userPassword: FieldValue.delete() });
    });
    await batch.commit();
    cleared += Math.min(400, affected.length - i);
    console.log(`  cleared ${cleared}/${affected.length}`);
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
