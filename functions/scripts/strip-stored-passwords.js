"use strict";

// Removes the leftover userPassword field from every user profile. Firebase Auth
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

async function main() {
  const users = await db.collection("users").get();
  const affected = users.docs.filter((doc) => doc.get("userPassword") !== undefined);
  console.log(`${users.size} profiles, ${affected.length} still holding a password.`);
  if (!affected.length) return;

  if (!apply) {
    affected.forEach((doc) => console.log(`  would clear ${doc.id}`));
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
