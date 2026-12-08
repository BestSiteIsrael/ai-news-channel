# הגדרה — מה נשאר לעשות פעם אחת

המערכת כבר רצה ב-GitHub Actions: היא מוצאת חדשות, כותבת תסריט, בודקת עובדות, מקריינת ומרנדרת וידאו.
שלושה דברים דורשים אותך, כי הם כוללים מפתחות וסיסמאות שרק אתה יוצר:

## 0. מפתח AI לכתיבת התסריטים (חובה) — 2 דקות

1. https://aistudio.google.com/apikey ← **Create API key** (חינם, בלי כרטיס אשראי).
2. GitHub ← Settings ← Secrets and variables ← Actions ← New repository secret:
   `GEMINI_API_KEY` = המפתח.

גיבוי אופציונלי (אם המכסה של Gemini נגמרת יום אחד): מפתח חינמי של Groq (`GROQ_API_KEY`),
Cerebras (`CEREBRAS_API_KEY`) או OpenRouter (`OPENROUTER_API_KEY`). המערכת עוברת ביניהם אוטומטית.

## 1. חיבור ל-Wix (לוח האישורים) — 3 דקות

1. היכנס ל-https://manage.wix.com/account/api-keys ← **Generate API Key**.
2. שם: `ai-news-channel`. הרשאות: **Wix Data** (קריאה וכתיבה של CMS). בחר את האתר **The AI Signal**.
3. העתק את המפתח.
4. בריפו ב-GitHub: **Settings → Secrets and variables → Actions → New repository secret**
   - שם: `WIX_API_KEY`, ערך: המפתח.

מזהה האתר כבר מוגדר ב-`config/channel.json`.

**איך מאשרים פרק:** דשבורד Wix ← CMS ← **Episodes (control panel)** ← מסמנים ✔ ב-**Approved**.
(עובד גם מאפליקציית Wix בטלפון.) תוך שעתיים לכל היותר הפרק מרונדר ומתפרסם.
רוצה מיד? GitHub ← Actions ← **Produce** ← Run workflow ← מזהה הפרק (למשל `2026-12-06`).

## 2. יוטיוב — העלאה אוטומטית (אופציונלי)

**חשוב לדעת:** יוטיוב נועלת כ"פרטי" כל וידאו שהועלה דרך API של פרויקט שלא עבר את ה-Audit שלהם, ואין ערעור.
לכן ההעלאה האוטומטית כבויה עד שתעבור Audit. בינתיים כל הקבצים מחכים ב-GitHub Release
(Releases בריפו) עם קובץ `upload-info.txt` שכולל כותרת, תיאור ותגיות מוכנים להדבקה.

כשתרצה להפעיל:
1. https://console.cloud.google.com ← פרויקט חדש ← הפעל **YouTube Data API v3**.
2. **OAuth consent screen**: External, והעבר ל-**In production** (אחרת הטוקן פג אחרי 7 ימים).
3. **Credentials → Create OAuth client → Desktop app** ← העתק Client ID ו-Secret.
4. במחשב: `YT_CLIENT_ID=... YT_CLIENT_SECRET=... npm run youtube:auth` ← אשר בדפדפן ← יודפס Refresh Token.
5. הוסף ל-GitHub Secrets: `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`.
6. הגש Audit: https://support.google.com/youtube/contact/yt_api_form
7. אחרי אישור: Settings ← Variables ← `YOUTUBE_API_AUDITED` = `true`.

## 3. טיקטוק ואינסטגרם

ה-API שלהם דורש אישור אפליקציה, אז בשלב הזה ההעלאה ידנית: הורד את קבצי ה-`short-*.mp4` מה-Release
(אפשר מהטלפון) והעלה. הכיתוב המוכן נמצא ב-`upload-info.txt`.
טיקטוק מחייבת לסמן תוכן שנוצר ב-AI — סמן את המתג "AI-generated" בהעלאה.

## הגדרות שימושיות (Settings → Variables)

| משתנה | מה עושה |
|---|---|
| `APPROVAL_REQUIRED` = `false` | בלי אישור ידני — הכל אוטומטי |
| `VOICE_ID` | קול אחר, למשל `am_michael`, `bf_emma` |
| `YOUTUBE_PRIVACY` | `public` / `unlisted` / `private` |

שם הערוץ, צבעים, מספר סיפורים ומקורות: `config/channel.json` ו-`config/sources.json`.

## תחנת ההקלטה (המחשב שלך, Windows)

סרטונים שמראים מסכים בתוך Claude, ChatGPT או Google מוקלטים על המחשב שלך, בפרופיל Chrome נפרד עם חשבונות הבוט. נושאים ציבוריים (למשל פרויקטים ב-GitHub) מוקלטים בענן בלי התחנה.

1. **חשבונות לבוט:** חשבון Gmail חדש, והרשמה איתו ל-claude.ai ול-chatgpt.com ("Continue with Google", תוכנית חינמית). כדאי להכניס ליומן ול-Drive של הבוט כמה פגישות ומסמכים לדוגמה, כדי שההדגמות ייראו אמיתיות.
2. **טוקן ל-GitHub:** בכתובת https://github.com/settings/personal-access-tokens/new: בעלים BestSiteIsrael, רק המאגר ai-news-channel, והרשאות Contents ו-Actions ברמת Read and write.
3. **התקנה:** ב-PowerShell במחשב:
   `irm https://raw.githubusercontent.com/BestSiteIsrael/ai-news-channel/main/station/install.ps1 | iex`
   מדביקים את הטוקן ואת מפתח Gemini. בסוף נפתח Chrome עם פרופיל הבוט: מתחברים לחשבון Google של הבוט, ל-Claude ול-ChatGPT, וסוגרים את החלון.

מכאן התחנה בודקת כל רבע שעה אם יש פרק שמחכה להקלטה. כשיש, נפתח חלון Chrome לכמה דקות, הבוט מבצע את השלבים, ההקלטה עולה ל-GitHub וההפקה בענן מתחילה מעצמה. היומן נשמר ב-`station.log` בתיקיית הפרויקט.
