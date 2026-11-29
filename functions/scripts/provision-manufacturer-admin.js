#!/usr/bin/env node
"use strict";

// Provision one SKC manufacturer administrator in Firebase Production.
// Run from the functions directory after: npm install
// Authenticate first with: gcloud auth application-default login
// Then run: node scripts/provision-manufacturer-admin.js
//
// This script never connects to emulators and requires typing the exact
// production project ID before it performs any write.

const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getDatabase } = require("firebase-admin/database");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");

const PROJECT_ID = "skc-cloud-c4f27";
const DATABASE_URL =
  "https://skc-cloud-c4f27-default-rtdb.europe-west1.firebasedatabase.app";
const ADMIN_PATH = "skc/security/manufacturerAdmins";

async function main() {
  if (
    process.env.FUNCTIONS_EMULATOR === "true" ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST ||
    process.env.FIREBASE_DATABASE_EMULATOR_HOST
  ) {
    throw new Error("Emulator variables detected. Unset them before running this production-only script.");
  }

  if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== PROJECT_ID) {
    throw new Error(`GCLOUD_PROJECT must be ${PROJECT_ID} (or unset).`);
  }

  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    console.log("\nSKC — יצירת מנהל יצרן בסביבת Production");
    console.log(`Project: ${PROJECT_ID}`);
    console.log("הפעולה תיצור/תעדכן רשומת הרשאה בנתיב:");
    console.log(`${ADMIN_PATH}/{uid}`);
    const confirmation = (await rl.question(
      `\nכדי לאשר כתיבה לייצור, הקלד בדיוק ${PROJECT_ID}: `
    )).trim();

    if (confirmation !== PROJECT_ID) {
      throw new Error("האישור לא תאם. לא בוצעו שינויים.");
    }

    const email = (await rl.question("כתובת הדוא״ל של מנהל היצרן: ")).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("כתובת הדוא״ל אינה תקינה.");
    }

    const app = initializeApp({
      credential: applicationDefault(),
      projectId: PROJECT_ID,
      databaseURL: DATABASE_URL
    });
    const auth = getAuth(app);
    const db = getDatabase(app);

    let user;
    let createdAuthUser = false;
    try {
      user = await auth.getUserByEmail(email);
      if (user.disabled) throw new Error("חשבון Firebase קיים אך מושבת. יש להפעיל אותו בממשק Firebase לפני מתן הרשאת יצרן.");
      console.log(`נמצא חשבון Firebase קיים: ${user.uid}. הסיסמה שלו לא תשונה.`);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
      user = await auth.createUser({
        email,
        emailVerified: false,
        disabled: false
      });
      createdAuthUser = true;
      console.log(`נוצר משתמש Firebase חדש: ${user.uid}`);
    }

    const adminRef = db.ref(`${ADMIN_PATH}/${user.uid}`);
    try {
      const result = await adminRef.transaction((current) => {
        if (current && current.role && current.role !== "manufacturer") {
          return;
        }
        return {
          ...(current && typeof current === "object" ? current : {}),
          active: true,
          role: "manufacturer",
          email
        };
      }, undefined, false);

      if (!result.committed) {
        throw new Error("למשתמש קיימת רשומת הרשאה בתפקיד אחר. לא שונתה הרשומה.");
      }
    } catch (error) {
      if (createdAuthUser) {
        try {
          await auth.deleteUser(user.uid);
          console.error("חשבון Auth החדש הוסר בעקבות כשל בהגדרת ההרשאה.");
        } catch (rollbackError) {
          console.error("נדרש טיפול ידני: לא ניתן היה להסיר את חשבון Auth החדש:", rollbackError.message);
        }
      }
      throw error;
    }

    const resetLink = await auth.generatePasswordResetLink(email);
    console.log("\nההרשאה הוגדרה בהצלחה.");
    console.log("כעת יש להגדיר סיסמה באמצעות הקישור הבא (הקישור אישי ורגיש):");
    console.log(resetLink);
    console.log("\nלאחר קביעת הסיסמה, היכנס לפורטל היצרן. בכניסה הראשונה תתבקש להגדיר TOTP.");
    console.log("לא בוצע שינוי בקוד הפורטל, בנתוני ארונות או בשדות Firebase קיימים.");
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error("\nהפעולה נעצרה:", error.message);
  process.exitCode = 1;
});
