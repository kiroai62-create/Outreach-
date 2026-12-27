# DevsArun Outreach: Bot-Hosting.net par deploy aur use karne ki guide

Ye server aapke phone se AI calls karwata hai. Aap ek CSV dalte ho (kisi bhi business ki list),
AI har number ko Hindi mein politely call karta hai, aapki services samjhata hai, WhatsApp par
website ka link bhejta hai, aur har call ka result (interested / baad mein call / not interested)
dashboard mein save karta hai.

```
CSV  ->  Dashboard (Bot-Hosting server)  ->  Android app (Poco phone, SIM)  ->  business ka phone
                  |                                                              
                  +-> WhatsApp (aapka number)  ->  website link / details
```

---

## 1. Server banana

1. bot-hosting.net panel mein **Node.js** server banayein.
2. **Startup** tab:
   - Node version: **22 ya 24** (22.13 se naya).
   - Startup file (`JS_FILE` / main file): **`index.js`**
   - Git option ho to: `https://github.com/kiroai62-create/Outreach-.git`, branch `main`.
3. Git option na ho to GitHub se repo ka ZIP download karke **Files** mein upload aur unzip karein.
   `index.js` aur `package.json` seedhe `/home/container` mein hon (kisi sub-folder mein nahi).
   `node_modules` upload mat karein.

Panel start par khud `npm install` chalata hai. Koi build step nahi hai.

## 2. Settings (.env)

`.env.example` ko copy karke `.env` naam dein:

```ini
GEMINI_API_KEY=AIza...                 # https://aistudio.google.com/apikey  (ya baad mein dashboard se)
HTTP_GATEWAY_API_KEY=koi-lamba-secret  # optional
PUBLIC_URL=https://<aapka-address>     # optional, step 3 ke baad
SITE_URL=https://devsarun.io           # aapki website (default yehi hai)
```

Port mat daalein: panel `SERVER_PORT` deta hai, server wahi use karta hai.

## 3. Address

Panel ka **Network / Subdomain** wala address (ya `IP:port`) hi aapka dashboard address hai. Wahi
`PUBLIC_URL` mein daalkar restart karein. Phone ka app `http://` aur `https://` dono se judta hai.

## 4. Start aur pehla login

**Start** dabayein. Log mein dikhna chahiye:

```
DevsArun server listening on http://0.0.0.0:<port>
AI assistant ready (...)
```

Browser mein `https://<address>/console` kholein, pehla account banayein. **Setup key** maange to
`HTTP_GATEWAY_API_KEY` (ya `data/api-key.txt` ki key, ya log mein ek baar dikhi key) daalein.

## 5. Dashboard mein setup (is order mein)

Sab kuch **Outreach** page par "Before you start" list mein tick ho jaata hai.

1. **AI providers**
   - Gemini key daalein (call ke liye Gemini Live sabse natural hai).
   - Koi aur provider chahiye to type **OpenAI-compatible** chunein: **Base URL** aur **API key**
     daalein, **Test** dabayein. Groq, Cloudflare, Sarvam, OpenRouter, Mistral bhi isi page par hain.
   - Ek se zyada key daalne par ek fail ho to dusri apne aap use hoti hai.
2. **WhatsApp**: apna number QR se link karein (WhatsApp → Linked devices). Website ka link isi
   number se jaata hai.
3. **Phones**: Android app install karein (step 6), QR scan karke connect karein.
4. **Outreach → Your website**: website address check karein (baad mein `devsarun.tech` karna ho to yahin address badal kar **Save and read site** dabayein: AI ka bola hua address aur WhatsApp ka link dono apne aap naye address par chale jaate hain. Agar WhatsApp message ka link aapne haath se kuch aur set kiya tha to wo nahi badalta) aur **Save and read site** dabayein.
   Agar site padhi nahi gayi (kuch websites bots ko rokti hain) to apni services niche box mein
   likh dein. Portfolio ki jaankari (services, starting prices, projects) pehle se AI mein bhari hai;
   price wo tabhi batata hai jab koi puchhe, aur sirf "shuruaat se", final quote kabhi nahi.
5. **Outreach → New campaign**: CSV chunein, city likhein (jaise `Patna`), **Check file** se dekhein
   kaun se column mile, phir **Create campaign** aur **Start**.

## 6. Android app (Poco phone)

APK GitHub par apne aap banta hai: repo ke **Releases → Latest Android app** se
`DevsArun-Outreach.apk` phone par download karke install karein. (Pehle "Install unknown apps"
allow karna padega.)

Poco / Xiaomi (HyperOS ya MIUI) par ye settings zaroori hain, warna app background mein band ho
jaata hai ya call audio nahi chalta:

- **Settings → Apps → DevsArun Outreach → Autostart: ON**
- **Battery saver: No restrictions**
- **Settings → Additional settings → Developer options** (pehle About phone mein MIUI/OS version par
  7 baar tap karke chalu karein):
  - **USB debugging: ON**
  - **USB debugging (Security settings): ON**
  - **Wireless debugging: ON** (Wi-Fi par; app pehli baar isse call-audio helper start karta hai)
- Notification, microphone, phone, contacts permission: Allow
- **Display over other apps: Allow**
- Recent apps mein app ko **lock** kar dein (card ko neeche kheench kar lock icon).

App kholkar **AI tab → Connect** dabayein. Do tareeke hain:

- **Scan QR:** dashboard ke **Phones** page ka QR scan karein.
- **Type code:** scanner na chale ("Scanner not available") to ye chunein. Dashboard ke Phones page par QR
  ke neeche likha **Address** (jaise `https://outreach.apps.bot-hosting.cloud`) aur **8 akshar ka code**
  (jaise `ABCD 2345`) type karke **Connect** dabayein. Code 10 minute chalta hai; expire ho to dashboard
  par **New code** dabayein.

Setup ke baaki steps app mein hi likhe aate hain.

**Zaroori check:** phone mein SIM ho aur normal dialer se call lag sakti ho. Kuch tablets (Poco Pad
ke kuch variants) mein voice calling nahi hoti. Agar normal call nahi lagti to ye system bhi call
nahi kar paayega. Android 12 ya naya chahiye.

## 7. CSV kaisi honi chahiye

Koi bhi CSV chalti hai. Pehli line column ke naam hon. Ye naam apne aap pehchane jaate hain:

| Kya | Column ke naam (koi bhi) |
|---|---|
| Business ka naam | `name`, `title`, `business name`, `company`, `shop name` |
| Phone (zaroori) | `phone`, `mobile`, `contact`, `phone number`, `whatsapp` |
| Address | `address`, `full address`, `street` |
| Website | `website`, `web`, `url`, `site` |
| City | `city`, `town`, `district` |
| Category | `category`, `type`, `business type` |
| Email | `email` |

Baaki **sabhi columns** (rating, reviews, owner ka naam, kuch bhi) AI ko us business ki extra jaankari
ke taur par mil jaate hain, aur wo unke hisaab se baat karta hai. Agar website column bhari hai to AI
"aapki website dekhi" kehkar sudhaar ki baat karta hai; khali hai to nayi website ki baat karta hai.

Phone `+91 98765 43210`, `098765 43210`, `98765-43210`, ek cell mein do number, sab chalte hain.
Landline (`0612 2234567`) bhi call hota hai, par WhatsApp ke liye AI number puchhta hai.
Galat ya duplicate numbers skip ho jaate hain aur **Check file** mein dikhte hain.

## 8. Calls kaise chalti hain

- Ek samay mein ek hi call, phone se. Phone par aapki apni call chal rahi ho to campaign ruk jaata hai.
- Calling ghante: default **10:00 se 19:00 (India time), Mon-Sat**. Campaign banate samay badal sakte hain.
- Jawab nahi mila: 2 ghante baad dobara, kul 3 koshish tak. "Baad mein call karein" kehne par 3 ghante baad.
- "Dobara call mat karo" kehne wale ka number apne aap **do-not-call list** mein chala jaata hai, sab campaigns mein.
- Har call ke baad lead par ye save hota hai: result, kisse baat hui, kis service mein interest, best time, notes,
  poori baatcheet (transcript), aur WhatsApp gaya ya nahi. Campaign ke andar **Download results (CSV)**.
- Jo "interested" bole aur link call mein nahi gaya, use call ke baad WhatsApp par link apne aap bhej diya jaata hai.
- AI ko bola gaya hai ki wo apne ko AI assistant bataye (agar koi puchhe), final price ya discount na de, kuch jhooth na bole.

## 9. Call mein dikkat ho to (Poco/Xiaomi)

Dashboard → **Phones** → phone ke card mein **"Last AI calls on this phone"** kholo. Har call ka hisaab
wahan likha aata hai:

- `picked up by: ...`: AI ne call kaise uthayi. `could not pick up on this phone` dikhe to app ko
  phone permission nahi mili: app mein **Start** dobara dabao (permissions phir se milti hain).
- `call in background audio processing (phone silent)`: sabse achha, pad se koi awaaz nahi aayegi.
  Poco/Xiaomi/Redmi par ye tareeka call ki awaaz dono taraf band kar deta hai, isliye app 1.2.8 se
  in phones par AI call hamesha normal call ki tarah chalti hai (`asked to leave background audio
  processing` dikhe to wo bhi theek hai).
- `audio stopped; caller speech X s ... AI voice played Y s`: har call ke end mein. X = 0 matlab AI tak
  caller ki awaaz nahi pahunchi, Y = 0 matlab AI ki awaaz call mein nahi gayi.
- `the phone has no call any more; stopping its audio`: call khatam hone ke baad helper ne khud audio
  band kiya (pehle ye atak jaata tha aur tab ka speaker restart tak band rehta tha).
- `handset silenced by redirect` / `by mute`: phone ne normal tareeka mana kiya, app ne doosre tareeke se
  speaker band kiya.
- `handset silenced by low`: baaki tareeke is phone par nahi chale. Call ki awaaz sabse kam volume par
  hai (bahut halki, band nahi), aur AI ke liye caller ki awaaz app khud badha deta hai.
- Jo tareeka ek baar chal gaya, agli calls mein wahi pehle second se lagta hai.
- `caller not heard after silencing ... undoing it`: us tareeke se AI caller ko sun nahi pa raha tha,
  isliye app ne use hata diya taaki baat chalti rahe. Aisa ho to pad ka speaker bajega.
  Tab pad mein **earphone ya USB-C earphone adapter laga do**: call ki awaaz earphone mein chali
  jaayegi aur pad se kuch nahi sunai dega.
- Ye log mujhe (ya developer ko) bhejoge to turant pata chalega ki pad par kya ho raha hai.

## 10. Dhyan dein

- **Kanoon:** India mein promotional calls ke liye TRAI ke telemarketing rules hain (registered
  telemarketer, DND/NCPR check). Normal mobile SIM se bahut zyada promotional calls karne par SIM block ho
  sakti hai. Pehle chhoti list se shuru karein aur apne SIM ke niyam dekh lein.
- **WhatsApp:** Baileys official API nahi hai. Bina puchhe bahut saare message bhejne par number ban ho sakta
  hai. Yahan link sirf unhe jaata hai jo call par haan bolte hain.
- **Data** `data/` folder mein hai (SQLite). Isko delete mat karein; reinstall se pehle backup lein.
- **WebSocket:** phone app server se `/v1/device-channel` WebSocket se judta hai. Bot-Hosting ke address
  par ye chalta hai ya nahi, ye yahan test nahi ho paaya. Phone pair hone ke baad "Online" na dikhe to
  panel support se WebSocket ke baare mein puchhein.
- **RAM:** WhatsApp + server ko lagbhag 200-300 MB chahiye.
- Phone mein SIM ka balance/plan call ke liye kaafi ho.
