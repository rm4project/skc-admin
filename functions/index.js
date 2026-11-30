
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onValueWritten } = require("firebase-functions/v2/database");
const logger = require("firebase-functions/logger");
const { getAuth } = require("firebase-admin/auth");

// זיהוי סביבת העבודה וחיבור למסד הנתונים הנכון
const projectId = process.env.GCLOUD_PROJECT || "skc-cloud-c4f27";

const databaseURL = process.env.FIREBASE_DATABASE_EMULATOR_HOST
  ? `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}?ns=${projectId}-default-rtdb`
  : "https://skc-cloud-c4f27-default-rtdb.europe-west1.firebasedatabase.app";

const app = initializeApp({
  projectId,
  databaseURL
});

const db = getDatabase(app);

setGlobalOptions({
  region: "europe-west1",
  maxInstances: 3
});

// אימות שמנהל היצרן השלים כניסה באמצעות TOTP.
function requireManufacturerTotp(request) {
  const secondFactor = request.auth?.token?.firebase?.sign_in_second_factor;

  if (secondFactor !== "totp") {
    throw new HttpsError(
      "permission-denied",
      "נדרשת התחברות עם אימות דו-שלבי"
    );
  }
}

// שליפת רשומת מנהל היצרן ואימות סטטוס והרשאה.
async function getActiveManufacturer(uid) {
  const snapshot = await db
    .ref(`skc/security/manufacturerAdmins/${uid}`)
    .get();

  const admin = snapshot.val();

  if (!admin || admin.active !== true || admin.role !== "manufacturer") {
    throw new HttpsError(
      "permission-denied",
      "אין לך הרשאת מנהל יצרן"
    );
  }

  return admin;
}


// בדיקת זכאות לפני הצגת/הפעלת תהליך TOTP במסך הכניסה.
// הפונקציה אינה מעניקה גישה לנתוני הפורטל.
exports.skcManufacturerEligibility = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  await getActiveManufacturer(request.auth.uid);

  let totpEnrolled = false;
  try {
    const user = await getAuth().getUser(request.auth.uid);
    totpEnrolled = (user.multiFactor?.enrolledFactors || [])
      .some((factor) => factor.factorId === "totp");
  } catch (error) {
    logger.error("Manufacturer eligibility lookup failed", {
      uid: request.auth.uid,
      message: error.message
    });
    throw new HttpsError("internal", "בדיקת הרשאות מנהל היצרן נכשלה");
  }

  return {
    success: true,
    eligible: true,
    role: "manufacturer",
    totpEnrolled
  };
});

// בדיקת תקינות וחיבור מאומת
exports.skcHealthCheck = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  logger.info("SKC health check", { uid: request.auth.uid });

  return {
    success: true,
    service: "SKC",
    status: "online",
    authenticated: true
  };
});

// בדיקת הרשאת מנהל יצרן
exports.skcManufacturerCheck = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  const uid = request.auth.uid;
  await getActiveManufacturer(uid);

  logger.info("Manufacturer access verified", { uid });

  return {
    success: true,
    role: "manufacturer",
    authorized: true
  };
});



// נתוני בסיס לפורטל היצרן: ארונות מהנתיב הקיים וארגונים ותיקים וחדשים.
exports.skcManufacturerGetOverview = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  await getActiveManufacturer(request.auth.uid);

  const [cabinetsSnapshot, legacyOrganizationsSnapshot, skcOrganizationsSnapshot] =
    await Promise.all([
      db.ref("cabinets").get(),
      db.ref("organizations").get(),
      db.ref("skc/organizations").get()
    ]);

  const rawCabinets = cabinetsSnapshot.val() || {};
  const legacyOrganizations = legacyOrganizationsSnapshot.val() || {};
  const skcOrganizations = skcOrganizationsSnapshot.val() || {};
  const cabinetEntries = Object.entries(rawCabinets);
  const maxItems = 500;

  const cabinets = cabinetEntries.slice(0, maxItems).map(([cabinetId, cabinet]) => ({
    cabinetId,
    cabinetName: typeof cabinet?.cabinetName === "string" ? cabinet.cabinetName : "",
    clientEmail: typeof cabinet?.clientEmail === "string" ? cabinet.clientEmail : "",
    active: cabinet?.suspended !== true && cabinet?.active !== false,
    suspended: cabinet?.suspended === true,
    orgId: typeof cabinet?.orgId === "string" ? cabinet.orgId : null,
    lastSeen: typeof cabinet?.lastSeen === "string" ? cabinet.lastSeen : "",
    lastSeenEpoch: Number(cabinet?.lastSeenEpoch) || 0,
    ipAddress: typeof cabinet?.ipAddress === "string" ? cabinet.ipAddress : "",
    firmware: typeof cabinet?.firmware === "string" ? cabinet.firmware : "",
    service: cabinet?.service && typeof cabinet.service === "object" ? cabinet.service : {}
  }));

  const byId = new Map();
  for (const [orgId, org] of Object.entries(legacyOrganizations)) {
    byId.set(orgId, {
      orgId,
      name: typeof org?.name === "string" ? org.name :
        typeof org?.displayName === "string" ? org.displayName :
        typeof org?.email === "string" ? org.email : "",
      active: org?.active !== false,
      source: "legacy"
    });
  }
  for (const [orgId, org] of Object.entries(skcOrganizations)) {
    byId.set(orgId, {
      orgId,
      name: typeof org?.name === "string" ? org.name : "",
      active: org?.active === true,
      source: "skc"
    });
  }

  const organizations = [...byId.values()].slice(0, maxItems);
  logger.info("Manufacturer overview loaded", {
    uid: request.auth.uid,
    cabinetCount: cabinets.length,
    organizationCount: organizations.length
  });
  return {
    success: true,
    cabinets,
    organizations,
    truncated: cabinetEntries.length > maxItems || byId.size > maxItems
  };
});


// עדכון שם וסטטוס של ארגון קיים על ידי מנהל יצרן מורשה.
exports.skcManufacturerUpdateOrganization = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  const uid = request.auth.uid;
  await getActiveManufacturer(uid);
  const orgId = String(request.data?.orgId || "").trim();
  const source = String(request.data?.source || "").trim();
  const name = String(request.data?.name || "").trim();
  const active = request.data?.active;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId) || !["legacy", "skc"].includes(source) || !name || name.length > 100 || typeof active !== "boolean") {
    throw new HttpsError("invalid-argument", "פרטי הארגון אינם תקינים");
  }
  const orgPath = source === "skc" ? "skc/organizations/" + orgId : "organizations/" + orgId;
  const orgRef = db.ref(orgPath);
  const snapshot = await orgRef.get();
  if (!snapshot.exists()) throw new HttpsError("not-found", "הארגון לא נמצא");
  await orgRef.update({ name, active });
  logger.info("Manufacturer updated organization", { uid, orgId, source, active });
  return { success: true, orgId, name, active };
});

// איתור בקרים שדיווחו לנתיב הקיים אך עדיין לא שויכו לארגון.
exports.skcManufacturerGetUnassignedCabinets = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  await getActiveManufacturer(request.auth.uid);

  const snapshot = await db.ref("cabinets").get();
  const all = snapshot.val() || {};
  const nowEpoch = Math.floor(Date.now() / 1000);
  const cabinets = Object.entries(all)
    .filter(([cabinetId, cabinet]) => {
      const validId = /^SKC-[0-9A-F]{6}$/.test(cabinetId);
      const discovered = cabinet && (
        Number(cabinet.lastSeenEpoch) > 0 ||
        (typeof cabinet.firmware === "string" && cabinet.firmware.length > 0) ||
        (typeof cabinet.ipAddress === "string" && cabinet.ipAddress.length > 0)
      );
      return validId && discovered &&
        (!cabinet.orgId || String(cabinet.orgId).trim() === "") &&
        cabinet.suspended !== true;
    })
    .slice(0, 200)
    .map(([cabinetId, cabinet]) => {
      const lastSeenEpoch = Number(cabinet.lastSeenEpoch) || 0;
      return {
        cabinetId,
        firmware: typeof cabinet.firmware === "string" ? cabinet.firmware : "",
        ipAddress: typeof cabinet.ipAddress === "string" ? cabinet.ipAddress : "",
        lastSeen: typeof cabinet.lastSeen === "string" ? cabinet.lastSeen : "",
        lastSeenEpoch,
        online: lastSeenEpoch > 0 && nowEpoch >= lastSeenEpoch && nowEpoch - lastSeenEpoch <= 25
      };
    })
    .sort((a, b) => a.cabinetId.localeCompare(b.cabinetId));

  return { success: true, cabinets };
});


// שיוך בקר שזוהה בפועל לארגון קיים. אין יצירת מזהה ארון ידני.
exports.skcManufacturerRegisterCabinet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  if (process.env.FUNCTIONS_EMULATOR !== "true") {
    throw new HttpsError("failed-precondition", "רישום ארונות זמין כרגע באמולטור בלבד");
  }

  requireManufacturerTotp(request);
  await getActiveManufacturer(request.auth.uid);

  const cabinetId = String(request.data?.cabinetId || "").trim().toUpperCase();
  const orgId = String(request.data?.orgId || "").trim();
  const cabinetName = String(request.data?.cabinetName || "").trim();

  if (
    !/^SKC-[0-9A-F]{6}$/.test(cabinetId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(orgId) ||
    !cabinetName || cabinetName.length > 100
  ) {
    throw new HttpsError("invalid-argument", "פרטי הארון או הארגון אינם תקינים");
  }

  const orgSnapshot = await db.ref(`skc/organizations/${orgId}`).get();
  const org = orgSnapshot.val();
  if (!org || org.active !== true) {
    throw new HttpsError("failed-precondition", "הארגון אינו קיים או אינו פעיל");
  }

  const cabinetRef = db.ref(`cabinets/${cabinetId}`);
  const transaction = await cabinetRef.transaction((current) => {
    if (!current) return;
    const alreadyLinked = typeof current.orgId === "string" && current.orgId.trim() !== "";
    const discovered = current.online === true ||
      (typeof current.firmware === "string" && current.firmware.length > 0) ||
      (typeof current.ipAddress === "string" && current.ipAddress.length > 0);

    if (
      alreadyLinked ||
      current.suspended === true ||
      !discovered
    ) return;

    current.orgId = orgId;
    current.cabinetName = cabinetName;
    return current;
  }, undefined, false);

  if (!transaction.committed) {
    throw new HttpsError(
      "failed-precondition",
      "הבקר לא נמצא, כבר משויך לארגון, מושבת או טרם דיווח למערכת"
    );
  }

  logger.info("Manufacturer registered cabinet", {
    manufacturerUid: request.auth.uid,
    cabinetId,
    orgId
  });

  return {
    success: true,
    cabinetId,
    orgId,
    cabinetName
  };
});


// העברת ארון בין ארגונים דרך פורטל היצרן בלבד.
exports.skcManufacturerTransferCabinet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  if (process.env.FUNCTIONS_EMULATOR !== "true") {
    throw new HttpsError("failed-precondition", "העברת ארונות זמינה כרגע באמולטור בלבד");
  }

  requireManufacturerTotp(request);
  await getActiveManufacturer(request.auth.uid);

  const cabinetId = String(request.data?.cabinetId || "").trim().toUpperCase();
  const expectedOldOrgId = String(request.data?.fromOrgId || "").trim();
  const newOrgId = String(request.data?.toOrgId || "").trim();
  const confirmation = String(request.data?.confirmation || "").trim();

  if (
    !/^SKC-[0-9A-F]{6}$/.test(cabinetId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(expectedOldOrgId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(newOrgId) ||
    confirmation !== cabinetId ||
    expectedOldOrgId === newOrgId
  ) {
    throw new HttpsError("invalid-argument", "פרטי ההעברה או אישור ההעברה אינם תקינים");
  }

  const newOrgSnapshot = await db.ref(`skc/organizations/${newOrgId}`).get();
  const newOrg = newOrgSnapshot.val();
  if (!newOrg || newOrg.active !== true) {
    throw new HttpsError("failed-precondition", "ארגון היעד אינו קיים או אינו פעיל");
  }

  const cabinetRef = db.ref(`cabinets/${cabinetId}`);
  const transferId = db.ref("skc/audit/cabinetTransfers").push().key;
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const lockRef = cabinetRef.child("_transferLock");

  const lockResult = await lockRef.transaction((current) => {
    if (current && Number(current.startedAt) > 0 &&
        nowMs - Number(current.startedAt) < 10 * 60 * 1000) return;
    return { id: transferId, startedAt: nowMs };
  }, undefined, false);

  if (!lockResult.committed) {
    throw new HttpsError("aborted", "מתבצעת כרגע פעולה אחרת בארון זה. נסה שוב מאוחר יותר");
  }

  try {
    const [cabinetSnapshot, systemAdminsSnapshot, oldSkcOrgSnapshot, oldLegacyOrgSnapshot] =
      await Promise.all([
        cabinetRef.get(),
        db.ref("skc/security/systemAdmins").get(),
        db.ref(`skc/organizations/${expectedOldOrgId}`).get(),
        db.ref(`organizations/${expectedOldOrgId}`).get()
      ]);

    const cabinet = cabinetSnapshot.val();
    if (!cabinet) throw new HttpsError("not-found", "הארון לא נמצא");
    if (cabinet.orgId !== expectedOldOrgId) {
      throw new HttpsError("failed-precondition", "שיוך הארון השתנה מאז פתיחת מסך ההעברה");
    }
    if (cabinet.suspended === true || cabinet.active === false) {
      throw new HttpsError("failed-precondition", "לא ניתן להעביר ארון מושבת או לא פעיל");
    }

    const lastSeenEpoch = Number(cabinet.lastSeenEpoch) || 0;
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (lastSeenEpoch <= 0 || nowEpoch < lastSeenEpoch || nowEpoch - lastSeenEpoch > 25) {
      throw new HttpsError("failed-precondition", "יש לחבר את הארון לרשת ולהמתין לדיווח עדכני לפני העברת בעלות");
    }

    const users = cabinet.users && typeof cabinet.users === "object" ? cabinet.users : {};
    const cards = cabinet.rfidCards && typeof cabinet.rfidCards === "object" ? cabinet.rfidCards : {};
    const keys = cabinet.keys && typeof cabinet.keys === "object" ? cabinet.keys : {};
    const keysNotReturned = Object.entries(keys)
      .filter(([, key]) => !key || key.present !== true)
      .map(([keyId]) => keyId);
    if (keysNotReturned.length > 0) {
      throw new HttpsError(
        "failed-precondition",
        "לא ניתן להעביר ארון לפני שכל המפתחות מוחזרים ומצבם מאומת. מפתחות לבדיקה: " +
          keysNotReturned.slice(0, 10).join(", ")
      );
    }
    const systemAdmins = systemAdminsSnapshot.val() || {};
    const oldSkcOrg = oldSkcOrgSnapshot.val() || {};
    const oldLegacyOrg = oldLegacyOrgSnapshot.val() || {};
    const updates = {};

    // הסרת הרשאות הארון מכל מנהלי המערכת שהוקצו אליו.
    for (const [adminUid, systemAdmin] of Object.entries(systemAdmins)) {
      if (systemAdmin?.assignedCabinets?.[cabinetId] === true) {
        updates[`skc/security/systemAdmins/${adminUid}/assignedCabinets/${cabinetId}`] = null;
        const adminOrgId = String(systemAdmin.orgId || expectedOldOrgId);
        updates[`skc/organizations/${adminOrgId}/admins/${adminUid}/assignedCabinets/${cabinetId}`] = null;
      }
    }
    // ניקוי גם של רשומות החברות בארגון הישן, אם נותרו בהן שיוכים לא מסונכרנים.
    for (const [adminUid, membership] of Object.entries(oldSkcOrg.admins || {})) {
      if (membership?.assignedCabinets?.[cabinetId] === true) {
        updates[`skc/organizations/${expectedOldOrgId}/admins/${adminUid}/assignedCabinets/${cabinetId}`] = null;
      }
    }

    // ניקוי שיוך ישן באתר הלקוחות הוותיק, אם קיים.
    if (oldLegacyOrg.cabinets && oldLegacyOrg.cabinets[cabinetId]) {
      updates[`organizations/${expectedOldOrgId}/cabinets/${cabinetId}`] = null;
    }

    // העברת בעלות ושמירת תיעוד גם מתחת לארון וגם ביומן הביקורת המרכזי.
    const primaryAdmin = Object.values(newOrg.admins || {})
      .find(member => member?.active === true && member.role === "primaryAdmin");
    updates[`cabinets/${cabinetId}/orgId`] = newOrgId;
    updates[`cabinets/${cabinetId}/clientEmail`] = primaryAdmin?.email || null;
    updates[`cabinets/${cabinetId}/_transferLock`] = null;

    // נתוני עובדים ותגים שייכים לארגון הישן ולכן אינם עוברים לבעלים החדש.
    updates[`cabinets/${cabinetId}/users`] = null;
    updates[`cabinets/${cabinetId}/rfidCards`] = null;
    updates[`cabinets/${cabinetId}/rfidPending`] = null;

    // שמות/מיפוי המפתחות והמצב הפיזי נשמרים; הרשאות עובדים והמחזיק מתאפסים.
    for (const keyId of Object.keys(keys)) {
      updates[`cabinets/${cabinetId}/keys/${keyId}/accessMode`] = "admin";
      updates[`cabinets/${cabinetId}/keys/${keyId}/allowedUsers`] = "";
      updates[`cabinets/${cabinetId}/keys/${keyId}/holderName`] = "";
      updates[`cabinets/${cabinetId}/keys/${keyId}/takenDate`] = "";
      updates[`cabinets/${cabinetId}/keys/${keyId}/takenTime`] = "";
    }

    // ביטול פקודות ממתינות והגדרות התראות של הארגון הקודם.
    updates[`cabinets/${cabinetId}/remoteUnlock`] = false;
    updates[`cabinets/${cabinetId}/guestName`] = null;
    updates[`cabinets/${cabinetId}/remoteWifi`] = null;
    updates[`cabinets/${cabinetId}/alertSettings`] = null;
    updates[`cabinets/${cabinetId}/emailJsConfig`] = null;

    const historyEntry = {
      transferId,
      fromOrgId: expectedOldOrgId,
      fromOrgName: String(oldSkcOrg.name || oldLegacyOrg.name || oldLegacyOrg.displayName || ""),
      toOrgId: newOrgId,
      toOrgName: String(newOrg.name || ""),
      transferredAt: now,
      transferredBy: request.auth.uid,
      usersRevoked: Object.keys(users).length,
      rfidCardsRevoked: Object.keys(cards).length,
      keyPermissionsReset: Object.keys(keys).length
    };
    updates[`cabinets/${cabinetId}/ownershipHistory/${transferId}`] = historyEntry;
    updates[`skc/audit/cabinetTransfers/${transferId}`] = {
      ...historyEntry,
      cabinetId,
      manufacturerUid: request.auth.uid
    };

    await db.ref().update(updates);

    logger.info("Manufacturer transferred cabinet", {
      manufacturerUid: request.auth.uid,
      cabinetId,
      fromOrgId: expectedOldOrgId,
      toOrgId: newOrgId,
      transferId
    });

    return {
      success: true,
      transferId,
      cabinetId,
      fromOrgId: expectedOldOrgId,
      toOrgId: newOrgId,
      revokedUsers: Object.keys(users).length,
      revokedRfidCards: Object.keys(cards).length,
      resetKeyPermissions: Object.keys(keys).length
    };
  } catch (error) {
    try {
      await lockRef.transaction(current =>
        current?.id === transferId ? null : current,
      undefined, false);
    } catch (unlockError) {
      logger.error("Cabinet transfer lock cleanup failed", {
        cabinetId,
        transferId,
        message: unlockError.message
      });
    }
    if (error instanceof HttpsError) throw error;
    logger.error("Cabinet transfer failed", {
      cabinetId,
      transferId,
      message: error.message
    });
    throw new HttpsError("internal", "העברת הארון נכשלה. לא הושלם שינוי בעלות");
  }
});

// יצירת מנהל ראשי על ידי מנהל יצרן בלבד
exports.skcCreatePrimaryAdmin = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  if (process.env.FUNCTIONS_EMULATOR !== "true") {
    throw new HttpsError(
      "failed-precondition",
      "הפעולה עדיין אינה זמינה בסביבת הייצור"
    );
  }

  requireManufacturerTotp(request);

  const uid = request.auth.uid;
  await getActiveManufacturer(uid);

  const orgName = String(request.data?.orgName || "").trim();
  const adminName = String(request.data?.adminName || "").trim();
  const email = String(request.data?.email || "").trim().toLowerCase();

  if (
    !orgName ||
    !adminName ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    orgName.length > 100 ||
    adminName.length > 100
  ) {
    throw new HttpsError("invalid-argument", "פרטי הארגון או המנהל אינם תקינים");
  }

  let newUser = null;

  try {
    newUser = await getAuth().createUser({
      email,
      displayName: adminName,
      emailVerified: false
    });

    const orgRef = db.ref("skc/organizations").push();
    const orgId = orgRef.key;
    const now = new Date().toISOString();

    const setupLink = await getAuth().generatePasswordResetLink(email);

    const updates = {};

    updates[`skc/organizations/${orgId}`] = {
      name: orgName,
      active: true,
      createdAt: now,
      createdBy: uid,
      admins: {
        [newUser.uid]: {
          email,
          name: adminName,
          role: "primaryAdmin",
          active: true,
          createdAt: now
        }
      }
    };

    updates[`skc/security/primaryAdmins/${newUser.uid}`] = {
      orgId,
      email,
      active: true,
      role: "primaryAdmin",
      createdAt: now,
      createdBy: uid
    };

    await db.ref().update(updates);

    logger.info("Primary admin created", {
      manufacturerUid: uid,
      primaryAdminUid: newUser.uid,
      orgId
    });

    return {
      success: true,
      orgId,
      adminUid: newUser.uid,
      email,
      role: "primaryAdmin",
      setupLink
    };

  } catch (error) {
    if (newUser) {
      try {
        await getAuth().deleteUser(newUser.uid);
      } catch (cleanupError) {
        logger.error("Failed to clean up partial user", {
          uid: newUser.uid
        });
      }
    }

    if (error instanceof HttpsError) throw error;

    logger.error("Primary admin creation failed", {
      message: error.message
    });

    throw new HttpsError("internal", "יצירת המנהל הראשי נכשלה");
  }
});


// בדיקת הרשאת מנהל ראשי
// מעבר חד-פעמי של ארגון ותיק למבנה SKC החדש והגדרת מנהל ראשי.
// הפעולה אינה מעתיקה או משנה נתוני ארונות, מפתחות, עובדים או יומנים.
exports.skcManufacturerInitializeLegacyOrganization = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  const uid = request.auth.uid;
  await getActiveManufacturer(uid);

  const orgId = String(request.data?.orgId || "").trim();
  if (orgId !== "QtCM4v9VF6ctH9fbZLBUrsUz37d2" || uid !== orgId) {
    throw new HttpsError("permission-denied", "הפעולה מוגבלת לארגון שאושר ולחשבון מנהל היצרן שלו");
  }

  const [legacySnapshot, newOrgSnapshot, primarySnapshot, cabinetSnapshot] =
    await Promise.all([
      db.ref("organizations/" + orgId).get(),
      db.ref("skc/organizations/" + orgId).get(),
      db.ref("skc/security/primaryAdmins/" + uid).get(),
      db.ref("cabinets").get()
    ]);

  const legacy = legacySnapshot.val();
  if (!legacy || legacy.active !== true) {
    throw new HttpsError("failed-precondition", "הארגון הוותיק אינו קיים או אינו פעיל");
  }

  const name = String(legacy.name || legacy.displayName || "").trim();
  if (!name) {
    throw new HttpsError("failed-precondition", "לא נמצא שם תקין לארגון הוותיק");
  }

  const cabinetId = "SKC-6C6024";
  const cabinet = cabinetSnapshot.child(cabinetId).val();
  if (!cabinet || cabinet.orgId !== orgId) {
    throw new HttpsError("failed-precondition", "הארון הקיים אינו משויך למזהה הארגון הצפוי");
  }

  const existingOrg = newOrgSnapshot.val();
  const existingPrimary = primarySnapshot.val();
  if (existingOrg || existingPrimary) {
    const alreadyCorrect =
      existingOrg?.active === true &&
      existingOrg?.name === name &&
      existingOrg?.admins?.[uid]?.active === true &&
      existingOrg?.admins?.[uid]?.role === "primaryAdmin" &&
      existingPrimary?.active === true &&
      existingPrimary?.role === "primaryAdmin" &&
      existingPrimary?.orgId === orgId;

    if (alreadyCorrect) {
      return { success: true, alreadyConfigured: true, orgId, cabinetId };
    }
    throw new HttpsError("already-exists", "נמצאה רשומת SKC קיימת שאינה תואמת; לא בוצע שינוי");
  }

  const updates = {};
  updates["skc/organizations/" + orgId] = {
    name,
    active: true,
    admins: {
      [uid]: {
        active: true,
        role: "primaryAdmin",
        name: "רענן מנצור",
        email: "manzurani@gmail.com"
      }
    }
  };
  updates["skc/security/primaryAdmins/" + uid] = {
    active: true,
    role: "primaryAdmin",
    orgId
  };

  await db.ref().update(updates);

  logger.info("Legacy organization initialized in SKC", { uid, orgId, cabinetId });
  return { success: true, alreadyConfigured: false, orgId, cabinetId };
});


exports.skcPrimaryAdminCheck = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "נדרשת התחברות למערכת"
    );
  }

  const uid = request.auth.uid;

  // בדיקת רשומת מנהל ראשי
  const adminSnapshot = await db
    .ref(`skc/security/primaryAdmins/${uid}`)
    .get();

  const admin = adminSnapshot.val();

  if (
    !admin ||
    admin.active !== true ||
    admin.role !== "primaryAdmin" ||
    !admin.orgId
  ) {
    throw new HttpsError(
      "permission-denied",
      "אין לך הרשאת מנהל ראשי"
    );
  }

  // בדיקת הארגון
  const orgSnapshot = await db
    .ref(`skc/organizations/${admin.orgId}`)
    .get();

  const org = orgSnapshot.val();

  if (!org || org.active !== true) {
    throw new HttpsError(
      "permission-denied",
      "הארגון אינו פעיל"
    );
  }

  // בדיקה שהמנהל רשום גם בתוך הארגון
  const membership = org.admins?.[uid];

  if (
    !membership ||
    membership.active !== true ||
    membership.role !== "primaryAdmin"
  ) {
    throw new HttpsError(
      "permission-denied",
      "שיוך מנהל הארגון אינו תקין"
    );
  }

  logger.info("Primary admin access verified", {
    uid,
    orgId: admin.orgId
  });

  return {
    success: true,
    authorized: true,
    role: "primaryAdmin",
    orgId: admin.orgId,
    organizationName: org.name,
    adminName: typeof membership.name === "string" ? membership.name : ""
  };
});


// יצירת מנהל מערכת על ידי מנהל ראשי בלבד
exports.skcCreateSystemAdmin = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "נדרשת התחברות למערכת"
    );
  }

  // בשלב זה מאפשרים בדיקות באמולטור בלבד
  if (process.env.FUNCTIONS_EMULATOR !== "true") {
    throw new HttpsError(
      "failed-precondition",
      "הפעולה עדיין אינה זמינה בסביבת הייצור"
    );
  }

  const uid = request.auth.uid;

  // בדיקת הרשאת מנהל ראשי
  const adminSnapshot = await db
    .ref(`skc/security/primaryAdmins/${uid}`)
    .get();

  const admin = adminSnapshot.val();

  if (
    !admin ||
    admin.active !== true ||
    admin.role !== "primaryAdmin" ||
    !admin.orgId
  ) {
    throw new HttpsError(
      "permission-denied",
      "רק מנהל ראשי רשאי ליצור מנהל מערכת"
    );
  }

  const orgId = admin.orgId;

  // בדיקת הארגון
  const orgSnapshot = await db
    .ref(`skc/organizations/${orgId}`)
    .get();

  const org = orgSnapshot.val();

  if (!org || org.active !== true) {
    throw new HttpsError(
      "permission-denied",
      "הארגון אינו פעיל"
    );
  }

  // בדיקת החברות של המנהל הראשי בארגון
  const membership = org.admins?.[uid];

  if (
    !membership ||
    membership.active !== true ||
    membership.role !== "primaryAdmin"
  ) {
    throw new HttpsError(
      "permission-denied",
      "שיוך מנהל הארגון אינו תקין"
    );
  }

  // קבלת פרטי מנהל המערכת החדש
  const adminName = String(request.data?.adminName || "").trim();
  const email = String(request.data?.email || "")
    .trim()
    .toLowerCase();

  const cabinetIds = request.data?.cabinetIds;

  if (
    !adminName ||
    adminName.length > 100 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !Array.isArray(cabinetIds) ||
    cabinetIds.length === 0 ||
    cabinetIds.length > 100 ||
    cabinetIds.some(
      id => typeof id !== "string" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(id)
    )
  ) {
    throw new HttpsError(
      "invalid-argument",
      "פרטי מנהל המערכת או רשימת הארונות אינם תקינים"
    );
  }

  // מניעת כפילויות ברשימת הארונות
  const uniqueCabinetIds = [...new Set(cabinetIds)];

  if (uniqueCabinetIds.length !== cabinetIds.length) {
    throw new HttpsError(
      "invalid-argument",
      "רשימת הארונות מכילה כפילויות"
    );
  }

  // בדיקה שכל הארונות פעילים ושייכים לארגון
  const cabinetChecks = await Promise.all(
    uniqueCabinetIds.map(async (cabinetId) => {
      const snapshot = await db
        .ref(`cabinets/${cabinetId}`)
        .get();

      const cabinet = snapshot.val();

      if (
        !cabinet ||
        cabinet.suspended === true || cabinet.active === false ||
        cabinet.orgId !== orgId
      ) {
        throw new HttpsError(
          "permission-denied",
          `אין הרשאה לשייך את הארון ${cabinetId}`
        );
      }

      return cabinetId;
    })
  );

  let newUser = null;

  try {
    // יצירת חשבון Firebase Authentication
    newUser = await getAuth().createUser({
      email,
      displayName: adminName,
      emailVerified: false
    });

    const now = new Date().toISOString();

    // יצירת קישור להגדרת סיסמה
    const setupLink = await getAuth()
      .generatePasswordResetLink(email);

    // בניית רשימת הארונות המורשים
    const assignedCabinets = {};

    for (const cabinetId of cabinetChecks) {
      assignedCabinets[cabinetId] = true;
    }

    // כתיבה אטומית למסד הנתונים
    const updates = {};

    updates[
      `skc/organizations/${orgId}/admins/${newUser.uid}`
    ] = {
      email,
      name: adminName,
      role: "systemAdmin",
      active: true,
      assignedCabinets,
      createdAt: now,
      createdBy: uid
    };

    updates[
      `skc/security/systemAdmins/${newUser.uid}`
    ] = {
      orgId,
      email,
      role: "systemAdmin",
      active: true,
      assignedCabinets,
      createdAt: now,
      createdBy: uid
    };

    await db.ref().update(updates);

    logger.info("System admin created", {
      primaryAdminUid: uid,
      systemAdminUid: newUser.uid,
      orgId,
      cabinetCount: uniqueCabinetIds.length
    });

    return {
      success: true,
      adminUid: newUser.uid,
      email,
      role: "systemAdmin",
      orgId,
      assignedCabinets,
      setupLink
    };

  } catch (error) {
    // ניקוי חשבון Firebase אם תהליך היצירה נכשל
    if (newUser) {
      try {
        await getAuth().deleteUser(newUser.uid);
      } catch (cleanupError) {
        logger.error("Failed to clean up system admin user", {
          uid: newUser.uid
        });
      }
    }

    if (error instanceof HttpsError) {
      throw error;
    }

    logger.error("System admin creation failed", {
      message: error.message
    });

    throw new HttpsError(
      "internal",
      "יצירת מנהל המערכת נכשלה"
    );
  }
});


// רשימת מנהלי המערכת בארגון למנהל הראשי בלבד.
exports.skcPrimaryAdminListSystemAdmins = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  if (process.env.FUNCTIONS_EMULATOR !== "true") throw new HttpsError("failed-precondition", "ניהול מנהלי מערכת זמין כרגע באמולטור בלבד");
  const uid=request.auth.uid;
  const admin=(await db.ref(`skc/security/primaryAdmins/${uid}`).get()).val();
  if(!admin||admin.active!==true||admin.role!=="primaryAdmin"||!admin.orgId) throw new HttpsError("permission-denied","רק מנהל הארגון הראשי רשאי לנהל מנהלי מערכת");
  const org=(await db.ref(`skc/organizations/${admin.orgId}`).get()).val();
  if(!org||org.active!==true||org.admins?.[uid]?.active!==true||org.admins?.[uid]?.role!=="primaryAdmin") throw new HttpsError("permission-denied","הרשאת מנהל הארגון אינה תקינה");
  const [ss,cs]=await Promise.all([db.ref("skc/security/systemAdmins").get(),db.ref("cabinets").get()]);
  const security=ss.val()||{},cabinets=cs.val()||{};
  const admins=Object.entries(org.admins||{}).filter(([,m])=>m?.role==="systemAdmin").slice(0,200).map(([id,m])=>{
    const sec=security[id]||{};
    return {uid:id,name:String(m.name||""),email:String(m.email||sec.email||""),active:m.active===true&&sec.active===true,
      assignedCabinets:Object.keys(m.assignedCabinets||{}).filter(cid=>m.assignedCabinets[cid]===true&&sec.assignedCabinets?.[cid]===true&&cabinets[cid]?.orgId===admin.orgId)};
  }).sort((x,y)=>x.name.localeCompare(y.name,"he"));
  return {success:true,admins};
});


// עדכון סטטוס והקצאות למנהל מערכת. אין אפשרות לשנות מנהל ראשי.
exports.skcPrimaryAdminUpdateSystemAdmin = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","ניהול מנהלי מערכת זמין כרגע באמולטור בלבד");
  const uid=request.auth.uid,admin=(await db.ref(`skc/security/primaryAdmins/${uid}`).get()).val();
  if(!admin||admin.active!==true||admin.role!=="primaryAdmin"||!admin.orgId) throw new HttpsError("permission-denied","רק מנהל הארגון הראשי רשאי לנהל מנהלי מערכת");
  const orgId=admin.orgId,org=(await db.ref(`skc/organizations/${orgId}`).get()).val();
  if(!org||org.active!==true||org.admins?.[uid]?.active!==true||org.admins?.[uid]?.role!=="primaryAdmin") throw new HttpsError("permission-denied","הרשאת מנהל הארגון אינה תקינה");
  const targetUid=String(request.data?.adminUid||"").trim(),active=request.data?.active,cabinetIds=request.data?.cabinetIds;
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)||targetUid===uid||typeof active!=="boolean"||!Array.isArray(cabinetIds)||cabinetIds.length>100||cabinetIds.some(id=>typeof id!=="string"||!/^[A-Za-z0-9_-]{1,100}$/.test(id))) throw new HttpsError("invalid-argument","פרטי העדכון אינם תקינים");
  const member=org.admins?.[targetUid],security=(await db.ref(`skc/security/systemAdmins/${targetUid}`).get()).val();
  if(!member||member.role!=="systemAdmin"||!security||security.role!=="systemAdmin"||security.orgId!==orgId) throw new HttpsError("not-found","מנהל המערכת לא נמצא בארגון זה");
  const ids=[...new Set(cabinetIds)];
  if(ids.length!==cabinetIds.length) throw new HttpsError("invalid-argument","רשימת הארונות מכילה כפילויות");
  for(const id of ids){const c=(await db.ref(`cabinets/${id}`).get()).val();if(!c||c.orgId!==orgId||c.suspended===true||c.active===false)throw new HttpsError("permission-denied",`אין הרשאה לשייך את הארון ${id}`);}
  const auth=getAuth(),user=await auth.getUser(targetUid),wasDisabled=user.disabled,assigned=Object.fromEntries(ids.map(id=>[id,true])),auditId=db.ref("skc/audit/adminChanges").push().key;
  try{
    await auth.updateUser(targetUid,{disabled:!active});
    const updates={};
    updates[`skc/organizations/${orgId}/admins/${targetUid}/active`]=active;
    updates[`skc/organizations/${orgId}/admins/${targetUid}/assignedCabinets`]=assigned;
    updates[`skc/security/systemAdmins/${targetUid}/active`]=active;
    updates[`skc/security/systemAdmins/${targetUid}/assignedCabinets`]=assigned;
    updates[`skc/audit/adminChanges/${auditId}`]={adminUid:targetUid,changedBy:uid,orgId,active,assignedCabinets:ids,changedAt:new Date().toISOString()};
    await db.ref().update(updates);
  }catch(error){
    try{await auth.updateUser(targetUid,{disabled:wasDisabled});}catch(rollbackError){logger.error("System admin Auth rollback failed",{targetUid,message:rollbackError.message});}
    if(error instanceof HttpsError)throw error;
    logger.error("System admin update failed",{targetUid,message:error.message});
    throw new HttpsError("internal","עדכון מנהל המערכת נכשל");
  }
  logger.info("System admin updated",{changedBy:uid,targetUid,orgId,active,cabinetCount:ids.length});
  return {success:true,adminUid:targetUid,active,assignedCabinets:assigned};
});


// בדיקת הרשאת מנהל מערכת והארונות שהוקצו לו
exports.skcSystemAdminCheck = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "נדרשת התחברות למערכת"
    );
  }

  const uid = request.auth.uid;

  // בדיקת רשומת מנהל המערכת
  const adminSnapshot = await db
    .ref(`skc/security/systemAdmins/${uid}`)
    .get();

  const admin = adminSnapshot.val();

  if (
    !admin ||
    admin.active !== true ||
    admin.role !== "systemAdmin" ||
    !admin.orgId
  ) {
    throw new HttpsError(
      "permission-denied",
      "אין לך הרשאת מנהל מערכת"
    );
  }

  const orgId = admin.orgId;

  // בדיקת הארגון
  const orgSnapshot = await db
    .ref(`skc/organizations/${orgId}`)
    .get();

  const org = orgSnapshot.val();

  if (!org || org.active !== true) {
    throw new HttpsError(
      "permission-denied",
      "הארגון אינו פעיל"
    );
  }

  // בדיקת שיוך מנהל המערכת לארגון
  const membership = org.admins?.[uid];

  if (
    !membership ||
    membership.active !== true ||
    membership.role !== "systemAdmin"
  ) {
    throw new HttpsError(
      "permission-denied",
      "שיוך מנהל המערכת לארגון אינו תקין"
    );
  }

  // בדיקת התאמה בין רשומות ההרשאות
  const securityAssignments = admin.assignedCabinets || {};
  const orgAssignments = membership.assignedCabinets || {};

  if (
    JSON.stringify(
      Object.keys(securityAssignments).sort()
    ) !==
    JSON.stringify(
      Object.keys(orgAssignments).sort()
    )
  ) {
    throw new HttpsError(
      "permission-denied",
      "רשומות הרשאות הארונות אינן תואמות"
    );
  }

  // אימות שכל ארון משויך לאותו ארגון ופעיל
  const authorizedCabinets = {};

  for (const cabinetId of Object.keys(securityAssignments)) {
    if (securityAssignments[cabinetId] !== true ||
        orgAssignments[cabinetId] !== true) {
      continue;
    }

    const cabinetSnapshot = await db
      .ref(`cabinets/${cabinetId}`)
      .get();

    const cabinet = cabinetSnapshot.val();

    if (
      cabinet &&
      cabinet.suspended !== true && cabinet.active !== false &&
      cabinet.orgId === orgId
    ) {
      authorizedCabinets[cabinetId] = true;
    }
  }

  logger.info("System admin access verified", {
    uid,
    orgId,
    cabinetCount: Object.keys(authorizedCabinets).length
  });

  return {
    success: true,
    authorized: true,
    role: "systemAdmin",
    orgId,
    organizationName: org.name,
    adminName: typeof membership.name === "string" ? membership.name : "",
    assignedCabinets: authorizedCabinets
  };
});


// רשימת ארונות לממשק מנהלי הארגון: קריאה בלבד, עם סינון לפי הרשאות השרת.
exports.skcAdminGetCabinetOverview = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  const uid = request.auth.uid;
  let orgId = null;
  let role = null;
  let assignedCabinets = null;

  const primary = (await db.ref(`skc/security/primaryAdmins/${uid}`).get()).val();
  if (primary?.active === true && primary.role === "primaryAdmin" && primary.orgId) {
    orgId = primary.orgId;
    role = "primaryAdmin";
    const org = (await db.ref(`skc/organizations/${orgId}`).get()).val();
    const membership = org?.admins?.[uid];
    if (!org || org.active !== true || !membership ||
        membership.active !== true || membership.role !== "primaryAdmin") {
      throw new HttpsError("permission-denied", "הרשאת מנהל הארגון אינה תקינה");
    }
  } else {
    const system = (await db.ref(`skc/security/systemAdmins/${uid}`).get()).val();
    if (!system || system.active !== true || system.role !== "systemAdmin" || !system.orgId) {
      throw new HttpsError("permission-denied", "אין הרשאת מנהל מערכת");
    }
    orgId = system.orgId;
    role = "systemAdmin";
    assignedCabinets = system.assignedCabinets || {};
    const org = (await db.ref(`skc/organizations/${orgId}`).get()).val();
    const membership = org?.admins?.[uid];
    if (!org || org.active !== true || !membership ||
        membership.active !== true || membership.role !== "systemAdmin") {
      throw new HttpsError("permission-denied", "שיוך מנהל המערכת אינו תקין");
    }
    const memberAssignments = membership.assignedCabinets || {};
    if (JSON.stringify(Object.keys(assignedCabinets).sort()) !==
        JSON.stringify(Object.keys(memberAssignments).sort())) {
      throw new HttpsError("permission-denied", "רשומות הרשאות הארונות אינן תואמות");
    }
    for (const id of Object.keys(assignedCabinets)) {
      if (assignedCabinets[id] !== true || memberAssignments[id] !== true) {
        throw new HttpsError("permission-denied", "רשימת הארונות שהוקצתה אינה תקינה");
      }
    }
  }

  const nowEpoch = Math.floor(Date.now() / 1000);
  const allCabinets = (await db.ref("cabinets").get()).val() || {};
  const cabinets = Object.entries(allCabinets)
    .filter(([cabinetId, cabinet]) =>
      cabinet && cabinet.orgId === orgId &&
      cabinet.suspended !== true && cabinet.active !== false &&
      (role === "primaryAdmin" || assignedCabinets?.[cabinetId] === true)
    )
    .slice(0, 500)
    .map(([cabinetId, cabinet]) => {
      const lastSeenEpoch = Number(cabinet.lastSeenEpoch) || 0;
      const secondsSinceSeen = lastSeenEpoch > 0 ? Math.max(0, nowEpoch - lastSeenEpoch) : null;
      // סף "מחובר" תואם לחלון 25 השניות שבו פעולות ניהול דורשות heartbeat עדכני.
      // 26–90 שניות מסומנות כתקשורת מתעכבת; מעל 90 שניות כלא מקוון.
      const connectionStatus = secondsSinceSeen === null
        ? "unknown"
        : secondsSinceSeen <= 25
          ? "online"
          : secondsSinceSeen <= 90
            ? "delayed"
            : "offline";
      return {
        cabinetId,
        cabinetName: typeof cabinet.cabinetName === "string" ? cabinet.cabinetName : "",
        lastSeen: typeof cabinet.lastSeen === "string" ? cabinet.lastSeen : "",
        lastSeenEpoch,
        secondsSinceSeen,
        connectionStatus,
        firmware: typeof cabinet.firmware === "string" ? cabinet.firmware : "",
        active: cabinet.suspended !== true && cabinet.active !== false
      };
    });
  return { success: true, role, orgId, cabinets, checkedAt: nowEpoch };
});


// שליפת עובדים, מפתחות וסטטוס תגי RFID לארון שהמנהל מורשה לנהל.
async function skcGetAuthorizedCabinetContext(uid, cabinetId) {
  const primary=(await db.ref(`skc/security/primaryAdmins/${uid}`).get()).val();
  let orgId=null,role=null;
  if(primary?.active===true&&primary.role==="primaryAdmin"&&primary.orgId){
    orgId=primary.orgId;role="primaryAdmin";
    const org=(await db.ref(`skc/organizations/${orgId}`).get()).val();
    if(!org||org.active!==true||org.admins?.[uid]?.active!==true||org.admins?.[uid]?.role!=="primaryAdmin")
      throw new HttpsError("permission-denied","הרשאת מנהל הארגון אינה תקינה");
  }else{
    const system=(await db.ref(`skc/security/systemAdmins/${uid}`).get()).val();
    if(!system||system.active!==true||system.role!=="systemAdmin"||!system.orgId)
      throw new HttpsError("permission-denied","אין הרשאת מנהל מערכת");
    orgId=system.orgId;role="systemAdmin";
    const org=(await db.ref(`skc/organizations/${orgId}`).get()).val();
    const membership=org?.admins?.[uid];
    if(!org||org.active!==true||membership?.active!==true||membership?.role!=="systemAdmin")
      throw new HttpsError("permission-denied","שיוך מנהל המערכת לארגון אינו תקין");
    const sec=system.assignedCabinets||{},member=membership.assignedCabinets||{};
    if(JSON.stringify(Object.keys(sec).sort())!==JSON.stringify(Object.keys(member).sort()))
      throw new HttpsError("permission-denied","רשומות הרשאות הארונות אינן תואמות");
    for(const id of Object.keys(sec)) if(sec[id]!==true||member[id]!==true)
      throw new HttpsError("permission-denied","רשימת הארונות שהוקצתה אינה תקינה");
    if(sec[cabinetId]!==true||member[cabinetId]!==true)
      throw new HttpsError("permission-denied","אין לך הרשאה לארון המבוקש");
  }
  const cabinet=(await db.ref(`cabinets/${cabinetId}`).get()).val();
  if(!cabinet||cabinet.orgId!==orgId||cabinet.suspended===true||cabinet.active===false)
    throw new HttpsError("permission-denied","הארון אינו פעיל או אינו שייך לארגון שלך");
  return {orgId,role,cabinet};
}

exports.skcAdminGetCabinetUsers = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","ניהול עובדים זמין כרגע באמולטור בלבד");
  const cabinetId=String(request.data?.cabinetId||"").trim();
  if(!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)) throw new HttpsError("invalid-argument","מזהה הארון אינו תקין");
  const {cabinet}=await skcGetAuthorizedCabinetContext(request.auth.uid,cabinetId);
  const now=Math.floor(Date.now()/1000),last=Number(cabinet.lastSeenEpoch)||0;
  if(last<=0||now<last||now-last>25) throw new HttpsError("failed-precondition","יש לחבר את הארון לרשת לפני ניהול עובדים והרשאות");
  const users=cabinet.users&&typeof cabinet.users==="object"?cabinet.users:{};
  const keys=cabinet.keys&&typeof cabinet.keys==="object"?cabinet.keys:{};
  const cards=cabinet.rfidCards&&typeof cabinet.rfidCards==="object"?cabinet.rfidCards:{};
  const employees=Object.entries(users).map(([id,user])=>{
    const cardEntries=Object.values(cards).filter(card=>card&&card.userId===id);
    return {id,name:String(user?.name||""),email:String(user?.email||""),role:user?.role==="admin"?"admin":"user",
      rfidCards:cardEntries.map(card=>({last6:String(card.last6||"").slice(-6),active:card.active===true}))};
  }).sort((x,y)=>x.name.localeCompare(y.name,"he"));
  const keyList=Object.entries(keys).map(([id,key])=>({id,name:String(key?.name||id),romId:String(key?.romId||key?.id||id),
    accessMode:String(key?.accessMode||"all"),allowedUsers:String(key?.allowedUsers||""),present:String(key?.status||"")==="in"||Number(key?.slot)>0,
    slot:Number(key?.slot)||0,status:String(key?.status||"")}));
  const pending=cabinet.rfidPending&&typeof cabinet.rfidPending==="object"?cabinet.rfidPending:{};
  const pendingCards=Object.entries(pending).map(([uid,item])=>({uid,last6:String(item?.last6||uid.slice(-6)).slice(-6),
    detectedAt:Number(item?.detectedAt)||0,status:String(item?.status||"pending")}));
  const unregistered=cabinet.unregisteredKey&&typeof cabinet.unregisteredKey==="object"?cabinet.unregisteredKey:null;
  return {success:true,cabinetId,employees,keys:keyList,pendingCards,
    unregisteredKey:unregistered?{romId:String(unregistered.romId||""),slot:Number(unregistered.slot)||0,
      timestamp:String(unregistered.timestamp||"")}:null};
});



// שיוך תג עובד שזוהה בבקר או ביטול התג הפעיל של עובד. תג אחד פעיל לכל עובד.
exports.skcAdminManageRfidCard = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","ניהול תגי RFID זמין כרגע באמולטור בלבד");
  const cabinetId=String(request.data?.cabinetId||"").trim();
  const action=request.data?.action;
  const userId=String(request.data?.userId||"").trim();
  const uid=String(request.data?.tagUid||"").trim().toUpperCase();
  if(!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)||!["assignPending","revokeUser"].includes(action)||
     (action==="assignPending"&&(!/^[A-Za-z0-9_-]{1,100}$/.test(userId)||!/^[0-9A-F]{8}$/.test(uid)))||
     (action==="revokeUser"&&!/^[A-Za-z0-9_-]{1,100}$/.test(userId)))
    throw new HttpsError("invalid-argument","פרטי תג ה-RFID אינם תקינים");
  const {orgId,cabinet}=await skcGetAuthorizedCabinetContext(request.auth.uid,cabinetId);
  const nowEpoch=Math.floor(Date.now()/1000),last=Number(cabinet.lastSeenEpoch)||0;
  if(last<=0||nowEpoch<last||nowEpoch-last>25) throw new HttpsError("failed-precondition","הארון חייב להיות מחובר כדי לנהל תגי RFID");
  const users=cabinet.users&&typeof cabinet.users==="object"?cabinet.users:{};
  if(!users[userId]) throw new HttpsError("not-found","העובד לא נמצא בארון");
  const cards=cabinet.rfidCards&&typeof cabinet.rfidCards==="object"?cabinet.rfidCards:{};
  const now=new Date().toISOString(),updates={},historyId=db.ref("cabinets/"+cabinetId+"/rfidHistory").push().key;
  let changed=0;
  if(action==="assignPending"){
    const pending=cabinet.rfidPending?.[uid];
    if(!pending||pending.status!=="pending") throw new HttpsError("failed-precondition","התג אינו מופיע כרגע ברשימת התגים החדשים שזוהו");
    const activeOther=Object.entries(cards).find(([cardUid,card])=>cardUid===uid&&card?.active===true&&card?.userId!==userId);
    if(activeOther) throw new HttpsError("already-exists","התג כבר משויך לעובד אחר");
    for(const [cardUid,card] of Object.entries(cards)){
      if(card?.userId===userId&&card.active===true){
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/active"]=false;
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/revokedAt"]=now;
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/revokedBy"]=request.auth.uid;
        changed++;
      }
    }
    updates["cabinets/"+cabinetId+"/rfidCards/"+uid]={userId,active:true,last6:uid.slice(-6),assignedAt:now,assignedBy:request.auth.uid};
    updates["cabinets/"+cabinetId+"/rfidPending/"+uid]=null;
    changed++;
  }else{
    for(const [cardUid,card] of Object.entries(cards)){
      if(card?.userId===userId&&card.active===true){
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/active"]=false;
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/revokedAt"]=now;
        updates["cabinets/"+cabinetId+"/rfidCards/"+cardUid+"/revokedBy"]=request.auth.uid;
        changed++;
      }
    }
  }
  updates["cabinets/"+cabinetId+"/rfidHistory/"+historyId]={action,userId,tagUid:action==="assignPending"?uid:null,
    changedCount:changed,changedBy:request.auth.uid,changedAt:now};
  const auditId=db.ref("skc/audit/rfidChanges").push().key;
  updates["skc/audit/rfidChanges/"+auditId]={cabinetId,orgId,action,userId,tagLast6:action==="assignPending"?uid.slice(-6):null,
    changedCount:changed,changedBy:request.auth.uid,changedAt:now};
  await db.ref().update(updates);
  return {success:true,action,userId,changedCount:changed,historyId};
});


// ניהול שבבי OneWire המוצמדים למפתחות: רישום חדש, החלפת שבב או שינוי שם.
exports.skcAdminManageKey = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","ניהול שבבי מפתחות זמין כרגע באמולטור בלבד");
  const cabinetId=String(request.data?.cabinetId||"").trim(),action=request.data?.action;
  const keyId=String(request.data?.keyId||"").trim(),name=String(request.data?.name||"").trim();
  if(!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)||!["register","rename","replace"].includes(action)||
     (action!=="register"&&!/^[A-Za-z0-9_-]{1,128}$/.test(keyId))||!name||name.length>100)
    throw new HttpsError("invalid-argument","פרטי המפתח אינם תקינים");
  const {orgId,cabinet}=await skcGetAuthorizedCabinetContext(request.auth.uid,cabinetId);
  const nowEpoch=Math.floor(Date.now()/1000),last=Number(cabinet.lastSeenEpoch)||0;
  if(last<=0||nowEpoch<last||nowEpoch-last>25) throw new HttpsError("failed-precondition","הארון חייב להיות מחובר כדי לנהל שבבי מפתחות");
  const keys=cabinet.keys&&typeof cabinet.keys==="object"?cabinet.keys:{};
  const detected=cabinet.unregisteredKey&&typeof cabinet.unregisteredKey==="object"?cabinet.unregisteredKey:null;
  const updates={},now=new Date().toISOString(),historyId=db.ref("cabinets/"+cabinetId+"/keyChipHistory").push().key;
  let effectiveKeyId=keyId,romId="";
  if(action==="register"||action==="replace"){
    romId=String(detected?.romId||"").trim().toUpperCase();
    if(!/^[0-9A-F]{16}$/.test(romId)||!(Number(detected?.slot)>=1&&Number(detected?.slot)<=36))
      throw new HttpsError("failed-precondition","לא זוהה כרגע שבב OneWire חדש בארון");
    if(Object.entries(keys).some(([id,key])=>id!==keyId&&String(key?.romId||key?.id||id).toUpperCase()===romId))
      throw new HttpsError("already-exists","שבב זה כבר משויך למפתח אחר");
  }
  if(action==="register"){
    effectiveKeyId=db.ref("cabinets/"+cabinetId+"/keys").push().key;
    updates["cabinets/"+cabinetId+"/keys/"+effectiveKeyId]={romId,name,accessMode:"admin",allowedUsers:"",
      holderName:"",status:"in",slot:Number(detected.slot),present:true,createdAt:now,createdBy:request.auth.uid};
    updates["cabinets/"+cabinetId+"/unregisteredKey"]=null;
  }else if(action==="rename"){
    if(!keys[keyId]) throw new HttpsError("not-found","המפתח לא נמצא בארון");
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/name"]=name;
  }else{
    if(!keys[keyId]) throw new HttpsError("not-found","המפתח שאותו רוצים להחליף לא נמצא");
    if(String(keys[keyId].status||"")!=="out"||Number(keys[keyId].slot||0)!==0) throw new HttpsError("failed-precondition","יש להוציא את המפתח הישן מהארון ולאמת שהסטטוס שלו out לפני החלפת השבב");
    const oldRom=String(keys[keyId].romId||keys[keyId].id||keyId).toUpperCase();
    if(oldRom===romId) throw new HttpsError("invalid-argument","השבב החדש זהה לשבב הקיים");
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/romId"]=romId;
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/name"]=name;
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/status"]="in";
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/slot"]=Number(detected.slot);
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/present"]=true;
    updates["cabinets/"+cabinetId+"/keys/"+keyId+"/holderName"]="";
    updates["cabinets/"+cabinetId+"/unregisteredKey"]=null;
  }
  updates["cabinets/"+cabinetId+"/keyChipHistory/"+historyId]={action,keyId:effectiveKeyId,name,romId:romId||String(keys[keyId]?.romId||""),
    slot:action==="register"||action==="replace"?Number(detected.slot):Number(keys[keyId]?.slot)||0,
    changedBy:request.auth.uid,changedAt:now};
  const auditId=db.ref("skc/audit/keyChipChanges").push().key;
  updates["skc/audit/keyChipChanges/"+auditId]={cabinetId,orgId,action,keyId:effectiveKeyId,
    romIdSuffix:(romId||String(keys[keyId]?.romId||"")).slice(-6),changedBy:request.auth.uid,changedAt:now};
  await db.ref().update(updates);
  return {success:true,action,keyId:effectiveKeyId,romIdSuffix:romId.slice(-6),historyId};
});

// היסטוריית פעולות מאוחדת לארון: תנועות מפתחות, עובדים, תגי RFID ושבבי OneWire.

// רישום פערי תקשורת לפי פעימות הלב של הבקר.
// אירועי הניתוק והחזרה נכתבים לאחר שהבקר חזר לדווח, עם זמן ניתוק משוער.
exports.skcCabinetHeartbeatGapLogger = onValueWritten(
  { ref: "/cabinets/{cabinetId}/lastSeenEpoch" },
  async (event) => {
    if (process.env.FUNCTIONS_EMULATOR !== "true") return;
    const cabinetId = String(event.params.cabinetId || "");
    if (!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)) return;

    const previousEpoch = Number(event.data.before.val()) || 0;
    const currentEpoch = Number(event.data.after.val()) || 0;
    const gapSeconds = currentEpoch - previousEpoch;
    const OFFLINE_THRESHOLD_SECONDS = 90;

    // אין אירוע אמין אם זו פעימה ראשונה, שעון הבקר לא מסונכרן או הזמן לא התקדם.
    if (previousEpoch <= 0 || currentEpoch <= previousEpoch ||
        gapSeconds <= OFFLINE_THRESHOLD_SECONDS) return;

    const outageId = "gap_" + previousEpoch + "_" + currentEpoch;
    const detectedAt = Math.floor(Date.now() / 1000);
    const disconnectedAt = previousEpoch + OFFLINE_THRESHOLD_SECONDS;
    const outageDuration = gapSeconds - OFFLINE_THRESHOLD_SECONDS;
    const base = "cabinets/" + cabinetId + "/connectionHistory/";

    const updates = {};
    updates[base + outageId + "_lost"] = {
      type: "connection",
      action: "disconnect",
      epoch: disconnectedAt,
      detectedAt,
      previousHeartbeatEpoch: previousEpoch,
      restoredHeartbeatEpoch: currentEpoch,
      durationSeconds: outageDuration,
      estimated: true
    };
    updates[base + outageId + "_restored"] = {
      type: "connection",
      action: "reconnect",
      epoch: currentEpoch,
      detectedAt,
      previousHeartbeatEpoch: previousEpoch,
      restoredHeartbeatEpoch: currentEpoch,
      durationSeconds: outageDuration,
      estimated: false
    };

    await db.ref().update(updates);
    logger.info("Cabinet communication gap recorded", {
      cabinetId, previousEpoch, currentEpoch, outageDuration
    });
  }
);

exports.skcAdminGetCabinetHistory = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","היסטוריית פעולות זמינה כרגע באמולטור בלבד");
  const cabinetId=String(request.data?.cabinetId||"").trim();
  if(!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)) throw new HttpsError("invalid-argument","מזהה הארון אינו תקין");
  const {cabinet}=await skcGetAuthorizedCabinetContext(request.auth.uid,cabinetId);
  const base="cabinets/"+cabinetId+"/";
  const [logsSnap,usersSnap,rfidSnap,keySnap,ownershipSnap,connectionSnap]=await Promise.all([
    db.ref(base+"logs").orderByKey().limitToLast(500).get(),
    db.ref(base+"usersHistory").orderByKey().limitToLast(200).get(),
    db.ref(base+"rfidHistory").orderByKey().limitToLast(200).get(),
    db.ref(base+"keyChipHistory").orderByKey().limitToLast(200).get(),
    db.ref(base+"ownershipHistory").orderByKey().limitToLast(100).get(),
    db.ref(base+"connectionHistory").orderByKey().limitToLast(200).get()
  ]);
  const events=[];
  const add=(id,type,item)=>{
    if(!item||typeof item!=="object") return;
    const epoch=Number(item.epoch)||0;
    const dateValue=item.timestamp||item.changedAt||item.transferredAt||"";
    const parsed=dateValue?Date.parse(dateValue):0;
    const when=epoch>0?epoch*1000:(Number.isFinite(parsed)?parsed:0);
    events.push({
      id:String(id),type,action:String(item.action||(type==="ownership"?"transfer":"")),when,
      date:String(item.date||""),time:String(item.time||""),
      userName:String(item.userName||(type==="ownership"?item.fromOrgName:"")),
      userId:String(item.userId||""),
      keyName:String(item.keyName||(type==="keyChip"?item.name:"")),
      keyId:String(item.keyId||""),
      slot:Number(item.slot)||0,
      tagLast6:String(item.tagLast6||item.tagUid||item.romId||"").slice(-6),
      fromOrgName:String(item.fromOrgName||""),toOrgName:String(item.toOrgName||""),
      changedBy:String(item.changedBy||item.transferredBy||""),
      details:type==="user"?String(item.newRole||item.oldRole||""):
        type==="connection"?(Number(item.durationSeconds)>0?"משך הפסקה: "+Number(item.durationSeconds)+" שניות":"") :
        type==="rfid"?"":type==="keyChip"?"":type==="ownership"?"":String(item.romId||"")
    });
  };
  for(const [id,item] of Object.entries(logsSnap.val()||{})) add(id,"movement",item);
  for(const [id,item] of Object.entries(usersSnap.val()||{})) add(id,"user",item);
  for(const [id,item] of Object.entries(rfidSnap.val()||{})) add(id,"rfid",item);
  for(const [id,item] of Object.entries(keySnap.val()||{})) add(id,"keyChip",item);
  for(const [id,item] of Object.entries(ownershipSnap.val()||{})) add(id,"ownership",item);
  for(const [id,item] of Object.entries(connectionSnap.val()||{})) add(id,"connection",item);
  events.sort((a,b)=>b.when-a.when);
  return {success:true,cabinetId,total:events.length,events:events.slice(0,1000)};
});

// דוח פעילות מאוחד לארגון: קריאה בלבד, עם אימות תפקיד והקצאות בצד השרת.
exports.skcAdminGetOrganizationHistory = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","דוח פעילות ארגוני זמין כרגע באמולטור בלבד");
  const from=String(request.data?.from||""),to=String(request.data?.to||"");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))
    throw new HttpsError("invalid-argument","יש לבחור תאריך התחלה וסיום תקינים");
  const fromMs=Date.parse(from+"T00:00:00.000Z"),toMs=Date.parse(to+"T23:59:59.999Z");
  if(!Number.isFinite(fromMs)||!Number.isFinite(toMs)||fromMs>toMs||toMs-fromMs>366*24*60*60*1000)
    throw new HttpsError("invalid-argument","טווח התאריכים אינו תקין או עולה על שנה");
  const uid=request.auth.uid;
  const primary=(await db.ref("skc/security/primaryAdmins/"+uid).get()).val();
  let orgId="",role="",assigned=null;
  if(primary?.active===true&&primary.role==="primaryAdmin"&&primary.orgId){
    orgId=String(primary.orgId);role="primaryAdmin";
    const org=(await db.ref("skc/organizations/"+orgId).get()).val();
    if(!org||org.active!==true||org.admins?.[uid]?.active!==true||org.admins?.[uid]?.role!=="primaryAdmin")
      throw new HttpsError("permission-denied","הרשאת מנהל הארגון אינה תקינה");
  }else{
    const system=(await db.ref("skc/security/systemAdmins/"+uid).get()).val();
    if(!system||system.active!==true||system.role!=="systemAdmin"||!system.orgId)
      throw new HttpsError("permission-denied","אין הרשאת מנהל מערכת");
    orgId=String(system.orgId);role="systemAdmin";assigned=system.assignedCabinets||{};
    const org=(await db.ref("skc/organizations/"+orgId).get()).val(),membership=org?.admins?.[uid];
    if(!org||org.active!==true||membership?.active!==true||membership?.role!=="systemAdmin")
      throw new HttpsError("permission-denied","שיוך מנהל המערכת אינו תקין");
    const memberAssignments=membership.assignedCabinets||{};
    if(JSON.stringify(Object.keys(assigned).sort())!==JSON.stringify(Object.keys(memberAssignments).sort()))
      throw new HttpsError("permission-denied","רשומות הרשאות הארונות אינן תואמות");
    for(const id of Object.keys(assigned)) if(assigned[id]!==true||memberAssignments[id]!==true)
      throw new HttpsError("permission-denied","רשימת הארונות שהוקצתה אינה תקינה");
  }
  const all=(await db.ref("cabinets").orderByChild("orgId").equalTo(orgId).get()).val()||{};
  const cabinetEntries=Object.entries(all).filter(([id,c])=>c&&c.suspended!==true&&c.active!==false&&
    (role==="primaryAdmin"||assigned?.[id]===true));
  const cabinets=cabinetEntries.slice(0,500);
  const events=[];
  let truncated=cabinetEntries.length>500;
  const limits={logs:30,usersHistory:15,rfidHistory:15,keyChipHistory:15,ownershipHistory:10,connectionHistory:40};
  const batches=[];
  for(let i=0;i<cabinets.length;i+=8) batches.push(cabinets.slice(i,i+8));
  for(const batch of batches){
    const results=await Promise.all(batch.map(async([cabinetId,cabinet])=>{
      const base="cabinets/"+cabinetId+"/";
      const paths=Object.keys(limits);
      const snaps=await Promise.all(paths.map(path=>db.ref(base+path).orderByKey().limitToLast(limits[path]).get()));
      const local=[];
      const add=(id,type,item)=>{
        if(!item||typeof item!=="object") return;
        const epoch=Number(item.epoch)||0;
        const dateValue=item.timestamp||item.changedAt||item.transferredAt||(item.date?String(item.date)+(item.time?"T"+String(item.time):"T00:00:00"):"");
        const parsed=dateValue?Date.parse(dateValue):0;
        const when=epoch>0?epoch*1000:(Number.isFinite(parsed)?parsed:0);
        if(!when||when<fromMs||when>toMs) return;
        local.push({
          cabinetId,cabinetName:String(cabinet.cabinetName||""),id:String(id),type,
          action:String(item.action||(type==="ownership"?"transfer":"")),when,
          date:String(item.date||""),time:String(item.time||""),
          userName:String(item.userName||(type==="ownership"?item.fromOrgName:"")),
          userId:String(item.userId||""),keyName:String(item.keyName||(type==="keyChip"?item.name:"")),
          keyId:String(item.keyId||""),slot:Number(item.slot)||0,
          tagLast6:String(item.tagLast6||item.tagUid||item.romId||"").slice(-6),
          fromOrgName:String(item.fromOrgName||""),toOrgName:String(item.toOrgName||""),
          changedBy:String(item.changedBy||item.transferredBy||""),
          details:type==="user"?String(item.newRole||item.oldRole||""):
            type==="connection"?(Number(item.durationSeconds)>0?"משך הפסקה: "+Number(item.durationSeconds)+" שניות":""):
            type==="rfid"||type==="keyChip"||type==="ownership"?"":String(item.romId||"")
        });
      };
      const types={logs:"movement",usersHistory:"user",rfidHistory:"rfid",keyChipHistory:"keyChip",ownershipHistory:"ownership",connectionHistory:"connection"};
      snaps.forEach((snap,index)=>{
        const path=paths[index],entries=Object.entries(snap.val()||{});
        if(entries.length>=limits[path]) truncated=true;
        for(const [id,item] of entries) add(id,types[path],item);
      });
      return local;
    }));
    for(const list of results) events.push(...list);
  }
  events.sort((a,b)=>b.when-a.when);
  const total=events.length;
  return {success:true,orgId,role,cabinetCount:cabinets.length,total,
    truncated:truncated||total>10000,events:events.slice(0,10000)};
});

// עדכון פרטי עובד והרשאות מפתחות או ביטול עובד תוך שמירת היסטוריה.
exports.skcAdminUpdateCabinetUser = onCall(async (request) => {
  if(!request.auth) throw new HttpsError("unauthenticated","נדרשת התחברות למערכת");
  if(process.env.FUNCTIONS_EMULATOR!=="true") throw new HttpsError("failed-precondition","ניהול עובדים זמין כרגע באמולטור בלבד");
  const cabinetId=String(request.data?.cabinetId||"").trim(),userId=String(request.data?.userId||"").trim();
  const action=request.data?.action, name=String(request.data?.name||"").trim(),email=String(request.data?.email||"").trim();
  const role=request.data?.role, keyIds=request.data?.keyIds;
  if(!/^SKC-[A-Z0-9]{6}$/.test(cabinetId)||!/^[A-Za-z0-9_-]{1,100}$/.test(userId)||
     !["create","update","deactivate"].includes(action)||!Array.isArray(keyIds)||keyIds.length>40||
     keyIds.some(id=>typeof id!=="string"||!/^[A-Za-z0-9_-]{1,100}$/.test(id))||
     new Set(keyIds).size!==keyIds.length)
    throw new HttpsError("invalid-argument","פרטי העובד או ההרשאות אינם תקינים");
  if(["create","update"].includes(action)&&(!name||name.length>100||email.length>150||
     (email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))||!["admin","user"].includes(role)))
    throw new HttpsError("invalid-argument","שם, דוא״ל או תפקיד אינם תקינים");
  const {orgId,cabinet}=await skcGetAuthorizedCabinetContext(request.auth.uid,cabinetId);
  const nowEpoch=Math.floor(Date.now()/1000),last=Number(cabinet.lastSeenEpoch)||0;
  if(last<=0||nowEpoch<last||nowEpoch-last>25) throw new HttpsError("failed-precondition","הארון אינו מחובר כרגע. לא בוצעו שינויים");
  const users=cabinet.users&&typeof cabinet.users==="object"?cabinet.users:{};
  const oldUser=users[userId];
  if(action==="create"&&oldUser) throw new HttpsError("already-exists","כבר קיים עובד עם מזהה זה");
  if(action!=="create"&&!oldUser) throw new HttpsError("not-found","העובד לא נמצא בארון זה");
  const keys=cabinet.keys&&typeof cabinet.keys==="object"?cabinet.keys:{};
  for(const id of keyIds) if(!keys[id]) throw new HttpsError("invalid-argument",`המפתח ${id} אינו שייך לארון`);
  const now=new Date().toISOString(),updates={},historyId=db.ref(`cabinets/${cabinetId}/usersHistory`).push().key;
  const cards=cabinet.rfidCards&&typeof cabinet.rfidCards==="object"?cabinet.rfidCards:{};
  const oldName=String(oldUser?.name||"");
  if(action==="deactivate"){
    updates[`cabinets/${cabinetId}/usersHistory/${historyId}`]={action:"deactivate",userId,userName:oldName,employeeSnapshot:oldUser,oldRole:String(oldUser.role||"user"),changedBy:request.auth.uid,changedAt:now};
    updates[`cabinets/${cabinetId}/users/${userId}`]=null;
    for(const [cardUid,card] of Object.entries(cards)){
      if(card?.userId===userId&&card.active===true){
        updates[`cabinets/${cabinetId}/rfidCards/${cardUid}/active`]=false;
        updates[`cabinets/${cabinetId}/rfidCards/${cardUid}/revokedAt`]=now;
        updates[`cabinets/${cabinetId}/rfidCards/${cardUid}/revokedBy`]=request.auth.uid;
      }
    }
    for(const [keyId,key] of Object.entries(keys)){
      if(String(key?.allowedUsers||"").split(",").map(x=>x.trim()).includes(userId)){
        const remaining=String(key.allowedUsers||"").split(",").map(x=>x.trim()).filter(x=>x&&x!==userId);
        updates[`cabinets/${cabinetId}/keys/${keyId}/allowedUsers`]=remaining.join(",");
      }
    }
  }else{
    const normalized={id:userId,name,email,role};
    updates[`cabinets/${cabinetId}/users/${userId}`]=normalized;
    for(const [keyId,key] of Object.entries(keys)){
      const currentMode=String(key?.accessMode||"all");
      const existing=String(key?.allowedUsers||"").split(",").map(x=>x.trim()).filter(Boolean);
      let effective=currentMode==="all"?Object.keys(users).filter(id=>id!==userId):currentMode==="specific"?existing.filter(id=>id!==userId):[];
      if(keyIds.includes(keyId)) effective.push(userId);
      effective=[...new Set(effective)];
      const allUserIds=Object.entries(users).filter(([id,u])=>id!==userId&&u?.role!=="admin").map(([id])=>id);
      if(allUserIds.every(id=>effective.includes(id))&&effective.includes(userId)){
        updates[`cabinets/${cabinetId}/keys/${keyId}/accessMode`]="all";
        updates[`cabinets/${cabinetId}/keys/${keyId}/allowedUsers`]="";
      }else if(effective.length){
        updates[`cabinets/${cabinetId}/keys/${keyId}/accessMode`]="specific";
        updates[`cabinets/${cabinetId}/keys/${keyId}/allowedUsers`]=effective.join(",");
      }else{
        updates[`cabinets/${cabinetId}/keys/${keyId}/accessMode`]="admin";
        updates[`cabinets/${cabinetId}/keys/${keyId}/allowedUsers`]="";
      }
    }
    updates[`cabinets/${cabinetId}/usersHistory/${historyId}`]={action,userId,userName:name,oldName,employeeSnapshot:oldUser||null,newEmployee:normalized,oldRole:String(oldUser?.role||""),newRole:role,changedBy:request.auth.uid,changedAt:now,allowedKeys:keyIds};
  }
  const auditId=db.ref("skc/audit/userChanges").push().key;
  updates[`skc/audit/userChanges/${auditId}`]={cabinetId,orgId,userId,action,changedBy:request.auth.uid,changedAt:now,allowedKeys:action==="update"?keyIds:[]};
  await db.ref().update(updates);
  logger.info("Cabinet user updated",{cabinetId,userId,action,changedBy:request.auth.uid});
  return {success:true,action,userId,historyId};
});


// בדיקת הרשאת מנהל מערכת לגישה לארון מסוים
exports.skcCheckCabinetAccess = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "נדרשת התחברות למערכת"
    );
  }

  const uid = request.auth.uid;
  const cabinetId = String(request.data?.cabinetId || "").trim();

  if (!cabinetId || !/^[A-Za-z0-9_-]{1,100}$/.test(cabinetId)) {
    throw new HttpsError(
      "invalid-argument",
      "מזהה הארון אינו תקין"
    );
  }

  // בדיקת מנהל המערכת
  const adminSnapshot = await db
    .ref(`skc/security/systemAdmins/${uid}`)
    .get();

  const admin = adminSnapshot.val();

  if (
    !admin ||
    admin.active !== true ||
    admin.role !== "systemAdmin" ||
    !admin.orgId
  ) {
    throw new HttpsError(
      "permission-denied",
      "אין לך הרשאת מנהל מערכת"
    );
  }

  const orgId = admin.orgId;

  // בדיקת הארגון
  const orgSnapshot = await db
    .ref(`skc/organizations/${orgId}`)
    .get();

  const org = orgSnapshot.val();

  if (!org || org.active !== true) {
    throw new HttpsError(
      "permission-denied",
      "הארגון אינו פעיל"
    );
  }

  // בדיקת שיוך המנהל לארגון
  const membership = org.admins?.[uid];

  if (
    !membership ||
    membership.active !== true ||
    membership.role !== "systemAdmin"
  ) {
    throw new HttpsError(
      "permission-denied",
      "שיוך מנהל המערכת אינו תקין"
    );
  }

  // בדיקת הרשאה מפורשת לארון
  if (
    admin.assignedCabinets?.[cabinetId] !== true ||
    membership.assignedCabinets?.[cabinetId] !== true
  ) {
    throw new HttpsError(
      "permission-denied",
      "אין לך הרשאה לארון המבוקש"
    );
  }

  // בדיקת הארון עצמו
  const cabinetSnapshot = await db
    .ref(`cabinets/${cabinetId}`)
    .get();

  const cabinet = cabinetSnapshot.val();

  if (
    !cabinet ||
    cabinet.suspended === true || cabinet.active === false ||
    cabinet.orgId !== orgId
  ) {
    throw new HttpsError(
      "permission-denied",
      "הארון אינו פעיל או אינו שייך לארגון שלך"
    );
  }

  logger.info("Cabinet access verified", {
    uid,
    orgId,
    cabinetId
  });

  return {
    success: true,
    authorized: true,
    cabinetId,
    orgId
  };
});

// שינוי סיסמה למשתמש על ידי יצרן (דורס את הסיסמה הישנה)
exports.skcManufacturerSetPassword = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "נדרשת התחברות");
  await getActiveManufacturer(request.auth.uid);

  const email = String(request.data?.email || "").trim().toLowerCase();
  const newPassword = String(request.data?.newPassword || "");

  if (!email || !email.includes("@") || newPassword.length < 6) {
    throw new HttpsError("invalid-argument", "אימייל או סיסמה לא תקינים");
  }

  try {
    const user = await getAuth().getUserByEmail(email);
    await getAuth().updateUser(user.uid, { password: newPassword });
    logger.info("Manufacturer set password", { manufacturer: request.auth.uid, targetEmail: email });
    return { success: true, uid: user.uid };
  } catch (error) {
    if (error.code === "auth/user-not-found") {
      const created = await getAuth().createUser({ email, password: newPassword });
      logger.info("Manufacturer created user", { manufacturer: request.auth.uid, email });
      return { success: true, uid: created.uid, created: true };
    }
    logger.error("Set password failed", { message: error.message });
    throw new HttpsError("internal", "שגיאה בשינוי הסיסמה: " + error.message);
  }
});
