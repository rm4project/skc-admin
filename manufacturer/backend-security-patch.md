# SKC — תיקון אבטחת אימות לפי תפקיד

המסמך מיועד להחלה על קובץ Cloud Functions הקיים בפרויקט המקומי `C:\\SKC-Functions`.
הוא אינו מפעיל שירות, אינו מבצע פריסה ואינו משנה את מסד הנתונים.

## מדיניות תפקידים

- מנהל יצרן (`manufacturer`): אימייל + סיסמה + TOTP.
- מנהל ראשי (`primaryAdmin`): אימייל + סיסמה, ללא TOTP.
- מנהל מערכת (`systemAdmin`): אימייל + סיסמה, ללא TOTP.
- אין להוסיף דרישת TOTP לפונקציות של מנהל ראשי או מנהל מערכת.

## 1. הוסף פונקציית בדיקת זכאות לפני הגדרת TOTP

הוסף בקובץ `index.js` את הפונקציה הבאה, אחרי `skcManufacturerCheck` או בסמוך אליה:

```js
// בדיקת זכאות לפורטל היצרן לפני דרישת TOTP
// הפונקציה אינה מעניקה גישה לפעולות ניהול; היא רק מוודאת את התפקיד.
exports.skcManufacturerEligibility = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "נדרשת התחברות למערכת");
  }

  const uid = request.auth.uid;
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

  return {
    success: true,
    role: "manufacturer",
    mfaRequired: true
  };
});
```

כך משתמש שאינו מנהל יצרן לא יתחיל בטעות תהליך רישום Google Authenticator.

## 2. הוסף בדיקת TOTP בצד השרת

הוסף פונקציית עזר אחת ליד הגדרות ה־Firebase, לפני ה־exports:

```js
function requireManufacturerTotp(request) {
  const secondFactor = request.auth?.token?.firebase?.sign_in_second_factor;

  if (secondFactor !== "totp") {
    throw new HttpsError(
      "permission-denied",
      "נדרש אימות דו־שלבי של מנהל היצרן"
    );
  }
}
```

## 3. הגבל את הדרישה לשתי פעולות של מנהל היצרן

בתוך `skcManufacturerCheck`, מיד אחרי בדיקת `request.auth` ולפני קריאת מסד הנתונים, הוסף:

```js
  requireManufacturerTotp(request);
```

בתוך `skcCreatePrimaryAdmin`, מיד אחרי בדיקת `request.auth` ולפני בדיקת סביבת האמולטור, הוסף גם:

```js
  requireManufacturerTotp(request);
```

אין להוסיף את הקריאה הזו ל־`skcPrimaryAdminCheck`, `skcCreateSystemAdmin`, `skcSystemAdminCheck` או `skcCheckCabinetAccess`. פונקציות אלה ימשיכו לבדוק הרשאות תפקיד וארגון כרגיל, ללא TOTP.

## 4. שינוי נדרש ב־manufacturer/login.html

בקובץ הכניסה של פורטל היצרן:

1. הוסף לייבוא Firebase Functions את `httpsCallable` (אם אינו מיובא כבר).
2. הגדר:
   ```js
   const checkManufacturerEligibility =
     httpsCallable(functions, "skcManufacturerEligibility");
   ```
3. מיד אחרי `signInWithEmailAndPassword` ולפני בדיקת `enrolledFactors`, קרא:
   ```js
   await checkManufacturerEligibility();
   ```

רק אחרי בדיקת הזכאות ממשיכים להגדרת TOTP או לאימות TOTP קיים. לאחר השלמת TOTP, `skcManufacturerCheck` בודקת שוב הרשאה — והפעם גם מחייבת TOTP בצד השרת.

## 5. בדיקות באמולטור בלבד

יש לבדוק לפחות את התרחישים הבאים לפני כל פריסה:

- מנהל יצרן פעיל ללא TOTP: זכאי להתחיל רישום TOTP, אך אינו מקבל גישה לפורטל לפני השלמתו.
- מנהל יצרן פעיל עם TOTP: `skcManufacturerCheck` מצליחה.
- מנהל יצרן ללא TOTP שמנסה לקרוא ישירות ל־`skcManufacturerCheck`: נדחה.
- משתמש שאינו מנהל יצרן: `skcManufacturerEligibility` נדחית, ולא מתחיל תהליך TOTP.
- מנהל ראשי ומנהל מערכת: בדיקות התפקיד הרגילות ממשיכות לפעול ללא דרישת TOTP.

**חשוב:** השינוי בקוד לבדו אינו מפעיל TOTP בחשבון Firebase. יש לוודא שהיכולת נתמכת ומופעלת בפרויקט לפני שימוש. אין לשדרג תוכנית, להפעיל מוצר בתשלום או לבצע פריסה כחלק מהבדיקה הזו.


## 6. איפוס סיסמה למנהל ראשי ולמנהל מערכת

למנהל ראשי (`primaryAdmin`) ולמנהל מערכת (`systemAdmin`) תהיה אפשרות **"שכחתי סיסמה"** במסך הכניסה שלהם. אין לדרוש מהם TOTP.

הדרך המועדפת היא להשתמש במנגנון איפוס הסיסמה המובנה של Firebase Authentication, מתוך מסך הכניסה. אין צורך ליצור Cloud Function חדשה או לשמור סיסמאות בעצמנו.

ייבוא:
```js
import { sendPasswordResetEmail } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
```

פעולת האיפוס:
```js
async function requestPasswordReset(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();

  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(normalizedEmail)) {
    throw new Error("יש להזין כתובת דוא״ל תקינה.");
  }

  await sendPasswordResetEmail(auth, normalizedEmail);
}
```

בממשק:
- קישור "שכחתי סיסמה" יופיע במסכי הכניסה של מנהל ראשי ומנהל מערכת.
- לאחר הזנת כתובת הדוא"ל, המערכת תציג הודעה ניטרלית: "אם קיימת כתובת מתאימה במערכת, יישלח אליה קישור לאיפוס סיסמה."
- יש להציג את אותה הודעה גם כאשר Firebase מחזיר שגיאת משתמש לא קיים, כדי לא לחשוף אם כתובת מסוימת רשומה במערכת.
- יש להציג הודעת שגיאה נפרדת רק לבעיות רשת או תקלות שירות כלליות.
- אין להוסיף אפשרות זו כמסלול עוקף לאימות הדו־שלבי של מנהל היצרן.
- שינוי הסיסמה יושלם דרך הקישור המאובטח ש־Firebase שולח לכתובת הדוא"ל הרשומה. לאחר מכן המשתמש יוכל להתחבר עם הסיסמה החדשה.

לפני שימוש יש לבדוק את תבנית הודעת איפוס הסיסמה ואת כתובות הדומיין המורשות ב־Firebase Console. אין צורך להפעיל מוצר בתשלום או לבצע פריסה כדי לתכנן ולכתוב את הממשק; אין לבצע שינוי בתוכנית או בהגדרות חיוב.


## 7. ממצא בבדיקת האתר הקיים — איפוס סיסמה כבר קיים

נבדק הקובץ `index.html` בענף `main` (האתר הקיים). כבר קיימים בו:
- כפתור במסך הכניסה: "שכחתי סיסמה / איפוס סיסמה למייל".
- פונקציית `handleForgotPassword()`.
- קריאה ל־`auth.sendPasswordResetEmail(email)` של Firebase Authentication.

לכן אין להוסיף מנגנון איפוס נוסף לפני שמוודאים שהמנגנון הקיים מתאים לכל חשבונות `primaryAdmin` ו־`systemAdmin`. חשבונות שנוצרו ב־Firebase Authentication עם כתובת דוא"ל תקינה יכולים להשתמש במנגנון זה, בכפוף להגדרות Firebase ולתבנית הדוא"ל.

**בדיקות נדרשות באמולטור/סביבת בדיקה:**
1. משתמש `primaryAdmin` מקבל הודעת איפוס לכתובת הרשומה.
2. משתמש `systemAdmin` מקבל הודעת איפוס לכתובת הרשומה.
3. קישור האיפוס מאפשר להגדיר סיסמה חדשה ולהתחבר.
4. איפוס סיסמה אינו משנה את התפקיד, שיוך הארגון או רשימת הארונות.
5. אין שינוי בקובץ `main/index.html` במסגרת עבודת הפורטל הנוכחית.

הערת אבטחה: הפונקציה הנוכחית מציגה הודעות שגיאה גולמיות של Firebase. לפני חשיפה רחבה מומלץ להציג הודעה ניטרלית שאינה מגלה אם כתובת דוא"ל קיימת במערכת, ולבדוק את הגדרת Email Enumeration Protection. שינוי זה ייעשה רק בענף העבודה ולא ב־`main` ללא אישור מפורש.
