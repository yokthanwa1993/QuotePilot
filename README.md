# QuotePilot Facebook Webhook — สรุปผลล่าสุด

## ภาพรวม
- รับ Webhook จาก Facebook (Messenger) และตอบกลับอัตโนมัติ
- ถ้าผู้ใช้ส่งลิงก์โพสต์ข้อความ: ดึงข้อความโพสต์แล้วตอบเป็น “ข้อความ”
- ถ้าผู้ใช้ส่งลิงก์โพสต์รูป: ดึง URL รูปจาก attachments แล้ว “ส่งรูปกลับไป” (attachment type=image)
- รองรับลิงก์แบบ `share/p/...` โดย resolve ไป canonical แล้วประกอบ composed id เพื่อเรียก Graph API
  - มีการ normalize ตัดพารามิเตอร์ออกอัตโนมัติ เช่น `?mibextid=...`

## ไฟล์/โค้ดที่เกี่ยวข้อง
- `src/server.js`
  - ฟังก์ชันหลัก:
    - `deriveReplyForUrl(url, fbToken)`: ตีความลิงก์ → เลือกตอบ “รูป” หรือ “ข้อความ”
    - `parseFbIdsFromUrlSimple(url)`: แยก `page_id`/`post_id` หรือ `username`/`post_id` จาก URL
    - `collectImageUrlsFromAttachments(attachments)`: รวม URL รูปจาก attachments/subattachments
  - Endpoints ที่ใช้งาน:
    - `POST /webhook`: รับอีเวนต์และตอบกลับผู้ใช้
    - `GET /inspect?url=... [&fb_token=...]`: ตรวจลิงก์และดึงข้อมูลจากโพสต์
    - `GET /fb/ids?url=... [&fb_token=...]`: คืน `{ pageId, postId, composedId, canonical }`
    - `GET /postid?url=...`: คืน `postId` (story_fbid)
    - `GET /resolve?url=... [&follow=1]`: ไล่ redirect chain
    - `GET /debug/config?token=...`, `GET /debug/webhooks?token=...`, `GET /debug/messages?token=...`
- `Dockerfile`: ใช้ `node:20-bullseye-slim` (ถอด puppeteer/chromium แล้ว)
- `public/privacy.html`: เพจ Privacy

## เงื่อนไขการตอบกลับ (สำคัญ)
- ถ้าข้อความ “มี URL”:
  - เป็นโพสต์รูป → ส่ง “รูป” กลับ (จาก `attachments.media.image.src`)
  - เป็นโพสต์ข้อความ → ส่ง “ข้อความโพสต์” (`message` หรือ `story`)
  - ดึงไม่ได้/สิทธิ์ไม่ครบ → จะไม่ echo เพื่อลดข้อความซ้ำที่ไม่เป็นประโยชน์
- ถ้า “ไม่มี URL” และตั้ง `ECHO_ENABLED=1` → echo ข้อความผู้ใช้

## ตัวแปรแวดล้อม (ENV)
- ส่งข้อความกลับผู้ใช้ (Send API):
  - `FB_PAGE_ACCESS_TOKEN` (จำเป็นสำหรับ `me/messages`)
- อ่านเนื้อหาโพสต์ (Graph API):
  - `FB_USER_ACCESS_TOKEN` (แนะนำ; ต้องมีสิทธิ์ `user_posts` ตามประเภทข้อมูล)
- อื่นๆ:
  - `FB_APP_SECRET` (ตรวจลายเซ็น webhook; เทสภายนอกตั้ง `SKIP_SIGNATURE=1` ชั่วคราวได้)
  - `FB_VERIFY_TOKEN` (สำหรับ `GET /webhook` verify)
  - `ECHO_ENABLED=0|1`, `SKIP_SIGNATURE=0|1`, `DEBUG_OPEN=0|1`, `DEBUG_TOKEN`
  - `WEBHOOK_LOG_DIR` ค่าเริ่มต้น `data`

## วิธีทดสอบเร็ว
- ตรวจ config:
  ```bash
  curl -sS 'https://<YOUR_DOMAIN>/debug/config?token=<DEBUG_TOKEN>'
  ```
- แกะ ID จากลิงก์ `share/p/...`:
  ```bash
  curl -sS 'https://<YOUR_DOMAIN>/fb/ids?url=<ENCODED_FACEBOOK_URL>'
  ```
- ตรวจอ่านโพสต์ (ต้องมี `FB_USER_ACCESS_TOKEN` บนเซิร์ฟเวอร์):
  ```bash
  curl -sS 'https://<YOUR_DOMAIN>/inspect?url=<ENCODED_FACEBOOK_URL>'
  ```
- ยิง webhook ทดสอบ (การตอบจริงจะถูกส่งไป Messenger):
  ```bash
  curl -sS -X POST 'https://<YOUR_DOMAIN>/webhook' \
    -H 'Content-Type: application/json' \
    -d '{"object":"page","entry":[{"messaging":[{"sender":{"id":"TEST"},"message":{"text":"https://www.facebook.com/share/p/XXXXXXXX/"}}]}]}'
  ```

## การ resolve ลิงก์ → composed id
- ถ้ามี `story_fbid`+`id` → composed id = `<page_id>_<story_fbid>`
- ถ้าเป็น `/{username}/posts/{postId}` หรือ `/{username}/posts/{slug}/{postId}`:
  - ขอ `page_id` ด้วย `/{username}?fields=id`
  - composed id = `<page_id>_<post_id>`
- จากนั้นเรียก `/{composedId}?fields=attachments{...},message,status_type` เพื่อดูชนิดโพสต์

### เคสพิเศษที่รองรับเพิ่ม
- `photo.php?fbid=...` → ดึงรูปตรงด้วย `/{fbid}?fields=images,from{id}` (ส่งรูปกลับทันที)
- ถ้าอ่านโพสต์ไม่ได้: ใช้ `og:image` เป็นภาพ fallback หรืออย่างน้อยส่ง “ลิงก์เดิม” เพื่อไม่เงียบ

## ตัวอย่างลิงก์ทดสอบ (เก็บกรณีที่เคยเจอ)
- โพสต์ข้อความ (ไม่มีรูป): `https://www.facebook.com/share/p/1E7ew3QLrC`
- โพสต์รูป (เพจ): `https://www.facebook.com/share/p/1ZzSXBNAmW/`
- รูปจาก photo.php: `https://www.facebook.com/share/1B9j2JfRP4/?mibextid=wwXIfr`

> หากมีลิงก์รูปแบบใหม่/แปลก ส่งมาเพิ่มได้ จะอัปเดต parser ให้รองรับต่อเนื่อง

## รูปแบบการส่งรูปกลับ (ตัวอย่าง payload)
```json
{
  "recipient": { "id": "<PSID>" },
  "message": {
    "attachment": {
      "type": "image",
      "payload": { "url": "<IMAGE_URL>", "is_reusable": true }
    }
  }
}
```

## Deploy (CapRover)
- สร้างแพ็กเกจและ deploy (ต้อง login และมีแอปอยู่ก่อนแล้ว):
```bash
rm -f caprover.tar && tar --exclude='./node_modules' --exclude='./data' --exclude='./caprover.tar' \
  -cf caprover.tar .dockerignore captain-definition Dockerfile package.json package-lock.json public src
caprover deploy -n <MACHINE> -a <APPNAME> -t ./caprover.tar --default
```
- ตั้งค่า ENV ที่ CapRover:
```bash
caprover apps env-set -n <MACHINE> -a <APPNAME> -e FB_PAGE_ACCESS_TOKEN=<PAGE_TOKEN>
caprover apps env-set -n <MACHINE> -a <APPNAME> -e FB_USER_ACCESS_TOKEN=<USER_TOKEN>
caprover apps env-set -n <MACHINE> -a <APPNAME> -e ECHO_ENABLED=0
caprover apps restart -n <MACHINE> -a <APPNAME>
```

## หมายเหตุ/ข้อจำกัด
- ถ้าไม่มีโทเค็นที่มีสิทธิ์เพียงพอ อาจอ่านโพสต์ไม่ได้ และข้อความที่มี URL จะไม่ echo
- ลิงก์ที่ต้อง login/จำกัดสิทธิ์ ต้องใช้โทเค็นที่ผ่าน App Review และมี scope ตามประเภทข้อมูล
- กรณีโพสต์รูปหลายรูป: ตอนนี้ส่งรูปแรกที่พบ ถ้าต้องการส่งหลายรูป ต้องขยายลอจิกเพิ่มเติม

set -e; URL='https://www.facebook.com/share/p/1ZzSXBNAmW/'; echo "[1] HEAD + canonical"; CANON=$(curl -sS -I -L --max-redirs 10 -H 'User-Agent: curl/8.0' "$URL" | tr -d '\r' | awk 'BEGIN{IGNORECASE=1} /^link:/{print}' | sed -n 's/.*<\([^>]*\)>; *rel="canonical".*/\1/p' | head -1); echo "canonical=$CANON"; echo; echo "[2] Extract username/post_id and resolve page_id"; PAGE_USERNAME=$(printf "%s" "$CANON" | sed -E 's#https?://(www\.)?facebook\.com/([^/]+)/posts/.*#\2#'); POST_ID=$(printf "%s" "$CANON" | grep -oE '/[0-9]{8,}(/|$)' | tail -1 | tr -d '/' ); echo "page_username=$PAGE_USERNAME"; echo "post_id=$POST_ID"; set -a; . ./.env 2>/dev/null || true; set +a; TOKEN="${FB_USER_ACCESS_TOKEN:-${FB_PAGE_ACCESS_TOKEN:-}}"; if [ -z "$TOKEN" ]; then echo 'NO_TOKEN in .env'; exit 0; fi; PAGE_ID=$(curl -sS "https://graph.facebook.com/v23.0/${PAGE_USERNAME}?fields=id&access_token=${TOKEN}" | grep -o '"id":"[0-9]\+"' | head -1 | grep -o '[0-9]\+'); echo "page_id=$PAGE_ID"; COMP="${PAGE_ID}_${POST_ID}"; echo "composite=$COMP"; echo; echo "[3] Fetch image URLs"; curl -sS -G "https://graph.facebook.com/v23.0/${COMP}" --data-urlencode 'fields=attachments.limit(25){media{image{src}},subattachments{media{image{src}}}}' --data-urlencode "access_token=${TOKEN}" | grep -o '"src":"[^"]\+"' | sed 's/"src":"//; s/"$//; s#\\/#/#g' | sort -u | awk 'BEGIN{print "--- IMAGE_URLS ---"} {print $0}' | cat
[1] HEAD + canonical
canonical=https://www.facebook.com/ExtremeITReview/posts/siri-%E0%B9%82%E0%B8%89%E0%B8%A1%E0%B9%83%E0%B8%AB%E0%B8%A1%E0%B9%88%E0%B8%9E%E0%B8%A3%E0%B9%89%E0%B8%AD%E0%B8%A1%E0%B8%9F%E0%B8%B5%E0%B9%80%E0%B8%88%E0%B8%AD%E0%B8%A3%E0%B9%8C-ai-%E0%B8%AD%E0%B8%B2%E0%B8%88%E0%B9%80%E0%B8%9B%E0%B8%B4%E0%B8%94%E0%B8%95%E0%B8%B1%E0%B8%A7%E0%B8%A5%E0%B9%88%E0%B8%B2%E0%B8%8A%E0%B9%89%E0%B8%B2%E0%B9%84%E0%B8%9B%E0%B8%9B%E0%B8%B5%E0%B8%AB%E0%B8%99%E0%B9%89%E0%B8%B2%E0%B9%81%E0%B8%97%E0%B8%99-%E0%B9%83%E0%B8%AB%E0%B9%89%E0%B9%80%E0%B8%AB%E0%B8%95%E0%B8%B8%E0%B8%9C%E0%B8%A5%E0%B8%A5%E0%B9%88%E0%B8%B2%E0%B8%8A%E0%B9%89%E0%B8%B2%E0%B9%81%E0%B8%95%E0%B9%88%E0%B8%AA%E0%B8%A1%E0%B8%9A%E0%B8%B9%E0%B8%A3%E0%B8%93/1303506437801816/

[2] Extract username/post_id and resolve page_id
page_username=ExtremeITReview
post_id=1303506437801816
page_id=743982799042719
composite=743982799042719_1303506437801816

[3] Fetch image URLs
--- IMAGE_URLS ---
https://scontent.fbkk13-3.fna.fbcdn.net/v/t39.30808-6/514396967_1303346577817802_4138614903936590592_n.jpg?stp=dst-jpg_s720x720_tt6&_nc_cat=110&ccb=1-7&_nc_sid=127cfc&_nc_ohc=oR0zK_-UZVsQ7kNvwHMBmQh&_nc_oc=Adnhlqdpm_FcG2amrfv6bsBarbals9M8XZEzzWGncGZd_NzfcZsddR-4Je6VzzF5faw&_nc_zt=23&_nc_ht=scontent.fbkk13-3.fna&edm=AJfPMC4EAAAA&_nc_gid=g-Gnc2Rwmd_L9fB5L8Gb_A&oh=00_AfWTL35a-5KUXfTxpeDIXDeglfffXavxMVjb4z1q2YXn7g&oe=689F7608


