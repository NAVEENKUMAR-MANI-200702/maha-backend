import admin from "firebase-admin";
import { env } from "./env";

let initialized = false;

export function getFirebaseAdmin() {
  if (!initialized && admin.apps.length === 0) {
    if (
      env.FIREBASE_PROJECT_ID &&
      env.FIREBASE_CLIENT_EMAIL &&
      env.FIREBASE_PRIVATE_KEY
    ) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: env.FIREBASE_PROJECT_ID,
          clientEmail: env.FIREBASE_CLIENT_EMAIL,
          privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        }),
      });
    } else {
      admin.initializeApp({
        credential: admin.credential.applicationDefault(),
      });
    }
    initialized = true;
  }

  return admin;
}

export async function verifyFirebaseIdToken(idToken: string) {
  const firebase = getFirebaseAdmin();
  return firebase.auth().verifyIdToken(idToken);
}

export async function deleteFirebaseAuthUser(uid: string) {
  const firebase = getFirebaseAdmin();
  return firebase.auth().deleteUser(uid);
}
