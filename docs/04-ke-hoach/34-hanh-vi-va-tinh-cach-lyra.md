---
title: "Thiết kế (23/12/2026): một bộ điều phối hành vi và hồ sơ tính cách cho Lyra — mặc định đứng yên, chỉ đi khi có lý do, cử chỉ theo trạng thái và cảm xúc"
updated: 2026-12-23
commit: fc61355fb
status: living
covers:
  - liva-ui/src/composables/useAvatarLocomotion.ts
  - liva-ui/src/composables/useAvatarSituations.ts
  - liva-ui/src/composables/useWidgetAvatarControl.ts
  - liva-ui/src/composables/useMonitorTravel.ts
  - liva-ui/src/utils/avatarIdleLifeLayer.ts
  - liva-ui/src/utils/avatarMood.ts
  - liva-ui/src/utils/avatarDirector.ts
  - liva-ui/src/utils/avatarDirectorRuntime.ts
  - liva-ui/src/utils/avatarIdleVariety.ts
  - liva-ui/src/utils/avatarHairBlow.ts
  - liva-ui/src/utils/avatarButterfly.ts
  - liva-ui/src/composables/useVoiceTurnEvents.ts
  - liva-ui/src/composables/footPlantIK.ts
---

# Hành vi và tính cách của Lyra

**Trạng thái: lead duyệt 23/12, đang làm.** Lời chủ dự án: "không thể để nó chạy loạn", "không thể vừa buồn vừa vẫy tay vui vẻ". Gốc lỗi: mỗi lớp tự quyết, không chỗ nào trả lời "Lyra đang làm gì và vì sao".

## a. Hiện trạng trước đợt này (tại 31dfdca46)

Đường dẫn tính từ `liva-ui/src/`. "Engine" là `composables/use3DModel.ts` và bản sao `workers/avatarWorker.ts`.

| Nguồn | Chỗ | Chọn theo | Ai chặn |
|---|---|---|---|
| Lang thang, 25% là chạy | `composables/useAvatarLocomotion.ts:175` | ngẫu nhiên, nghỉ 2,5–7 s | đang nghĩ, dùng công cụ, có hành động |
| Tự sang màn khác | `composables/useMonitorTravel.ts:138` | ngẫu nhiên, 2–7 phút | cờ `isBusy` |
| Thả sau khi kéo, bấm đúp: **chạy** ra góc | `components/VRMEngine.vue:826`, `:895` | luật cố định | không |
| Đến đứng cạnh bảng công cụ | `WidgetApp.vue:1191` | lý do rõ, không quay về | không |
| `come_closer`, `step_back`, nhảy, vẫy, gật từ model | `composables/useWidgetAvatarControl.ts:104`, `:236` | thẻ điều khiển | hồi chiêu, đang nghĩ |
| Clip theo cảm xúc và ý định | `composables/useWidgetAvatarControl.ts:185`, `utils/avatarEmotionScheduler.ts` | chữ trong câu | hồi chiêu, tâm trạng |
| Chào lúc mở, cử chỉ theo trời, nghiêng đầu, theo câu | `composables/useAvatarSituations.ts:47`, `:51`, `:68`, `:76`, `:83` | lý do; lúc rảnh ngẫu nhiên 4–9 phút | `isBusy` |
| Cử động vặt lúc rảnh (13 clip) | `utils/avatarIdleLifeLayer.ts:229`, engine `:1665` | túi ngẫu nhiên, 12–24 s | chỉ lọc tâm trạng |
| Đổi tư thế đứng | `utils/avatarIdleLifeLayer.ts:365` | ngẫu nhiên, 5,5–14 s | đang có clip |
| Cử chỉ tay khi nói | `utils/avatarSpeechGestureLayer.ts:815` | nhịp lời, mẫu ngẫu nhiên | clip, đi, bị xách |
| Gật khi nghe, ngó khi nghĩ | engine `:1705`, `:1707` | trạng thái lượt lời | cử chỉ đang chạy |
| Vi biểu cảm | engine `:2122`, `utils/avatarFaceLife.ts:88` | ngẫu nhiên | lọc tâm trạng |
| Phản ứng khi bấm, né ra góc | engine `:2170` | ngẫu nhiên | lọc tâm trạng |
| Hộp xác nhận, chuông | `WidgetApp.vue:1054`, `:1057` | lý do rõ | đang nghĩ |
| Cốc: MCP, ngủ, thức | `cup/CupApp.vue:918`, `:1218` | lệnh | không |

Thêm hai lỗ: tâm trạng chỉ đổi khi có thẻ cảm xúc (người dùng kể buồn không làm Lyra buồn), và dư âm hết sau 12 s.

## b. Trạng thái và ưu tiên

Trạng thái cao hơn thắng. "Nhỏ" là gật, nghiêng đầu, đổi trọng tâm, chỉnh tóc.

| Ưu tiên | Trạng thái | Tư thế, hướng nhìn, hướng thân | Cử chỉ được phép | Đi |
|---|---|---|---|---|
| 1 | Bị kéo | treo, nhìn theo tay | không | theo tay |
| 2 | Chờ người dùng (xác nhận, chuông) | đứng, nhìn và quay về người dùng | `confirm_ask`, `notify` một lần | không |
| 3 | Đang nghe: đang có tiếng người dùng (VAD), không phải micro đang mở; chen ngang lúc Lyra nói thì nghe ngay | đứng, mắt và thân về người dùng | gật nhỏ, nghiêng đầu | không |
| 4 | Đang nói | đứng, nhìn người dùng | cử chỉ theo lời | không |
| 5 | Nghĩ, dùng công cụ | nghĩ; hoặc nhìn bảng công cụ | dáng nghĩ, `done`/`apologize` khi xong | chỉ nhường chỗ |
| 6 | Vừa được chào, quay lại | đứng, quay về người dùng | một lời đón | không |
| 7 | Rảnh | đứng, nhìn theo con trỏ hoặc liếc quanh | một cử chỉ nhỏ, theo lịch | chỉ khi có lý do |

Luật cứng:

- **Đứng yên tại chỗ người dùng đặt** ("chỗ nhà"). Thả sau khi kéo: rơi thẳng xuống sàn, không trượt ra góc. Bấm đúp ra góc là lệnh của người dùng: giữ, nhưng đi bộ.
- Mỗi lệnh đi mang một trong bốn lý do: `được-gọi`, `nhường-chỗ`, `đổi-màn`, `về-chỗ-cũ`. Không có lý do thì bị từ chối. Xong việc công cụ thì về chỗ nhà. Model gọi "lại đây" đúng lúc đang nói thì hoãn đến khi nói xong (quá 30 s thì bỏ).
- Luôn đi bộ; chạy chỉ khi người dùng hoặc thẻ model nói rõ "chạy".
- Bỏ lang thang và hẹn giờ tự dạo. Đổi màn khi người dùng kéo qua hoặc chọn menu "Chuyển Lyra sang màn hình khác"; API của `useMonitorTravel` giữ nguyên.
- Rảnh: cách nhau 25–60 s, không lặp ba cái gần nhất; quá 10 phút không tương tác thì giãn còn 2–3 phút một lần. Cử chỉ theo trời, giờ nằm trong cùng lịch. Đổi trọng tâm chậm lại còn 20–45 s.
- **Thái độ với bạn tách khỏi cảm xúc của Lyra.** Bạn buồn: Lyra đồng cảm (mặt `relaxed`, cử chỉ `console`), không buồn theo. Bị chê: hối lỗi (`apologize`), không giận, không rũ. Lời người dùng đặt thái độ ngay, không đợi thẻ; câu phủ định ("không buồn", "hết buồn rồi", "đỡ mệt rồi") và "buồn cười", "buồn ngủ" không tính là buồn.
- **Quán tính.** Sau chuyện buồn, `happy` bị hạ thành `relaxed` trong 30–60 s (theo độ điềm tĩnh); tin vui nói rõ thì rút còn 10 s.
- Không cử chỉ nào để tay trước vùng dưới thắt lưng: đo vị trí cổ tay trên từng clip trong danh sách, clip trượt thì loại.

Không cần xin phép (vô thức): thở, chớp, đảo mắt nhỏ, tóc và vải, khớp môi.

**Cách dựng.** `utils/avatarDirector.ts` là hàm thuần `(trạng thái, sự kiện, hồ sơ) → (trạng thái mới, quyết định, lý do)`; ngẫu nhiên lấy từ hạt giống trong trạng thái. **Một thể hiện nằm trong engine** (worker hoặc đường dự phòng), vì lang thang, cử động vặt và gật đầu phát ra ngay ở đó; luồng chính chỉ gửi sự kiện và yêu cầu kèm lý do. Nhật ký vòng 200 dòng: giờ, nguồn, yêu cầu, cho hay từ chối, vì sao. Lịch riêng của cử động vặt, ngẫu nhiên lúc rảnh, lang thang và dạo màn bị xoá.

## c. Tính cách

Một tệp `utils/avatarPersonality.json`, bốn trục 0–1; tên nhân vật lạ thì dùng Bellatrix.

| Hồ sơ | năng lượng | ấm áp | tinh nghịch | điềm tĩnh |
|---|---|---|---|---|
| Bellatrix (mặc định: ấm, điềm đạm, hơi nghịch) | 0,40 | 0,80 | 0,35 | 0,75 |
| Taygeta (năng động) | 0,75 | 0,65 | 0,70 | 0,40 |

Bellatrix là mốc đã được chủ dự án duyệt động tác nên biên độ và tốc độ đúng bằng 1,0; nhân vật khác lệch so với đó (Δ = trừ đi giá trị của Bellatrix).

| Suy ra | Công thức |
|---|---|
| Biên độ | `1 + 0,5·Δnăng lượng − 0,2·Δđiềm tĩnh`, kẹp 0,85–1,15 |
| Tốc độ clip | `1 + 0,3·Δnăng lượng − 0,1·Δđiềm tĩnh`, kẹp 0,85–1,15 |
| Nhịp rảnh (s) | `60 − 35·năng lượng`, xê dịch ±15%, kẹp 25–60 |
| Cười nền | mức `smile_soft` đã duyệt nhân `ấm áp / ấm áp Bellatrix`; model không có `smile_soft` thì tính cách không thêm gì (nụ `relaxed_mouth` có sẵn giữ nguyên) |
| Nhóm ưa dùng | trọng số của mỗi cử chỉ nhỏ là tổng các trục của nhóm nó thuộc |

## d. Chuyển động nối nhau

- Cử chỉ → cử chỉ khác nhóm: nhả cái cũ về dáng đứng rồi mới vào cái mới (dáng theo tâm trạng đã làm vậy). Cùng nhóm thì trộn thẳng.
- Đi → cử chỉ: dừng hẳn, chân neo (`StandingFootPlant`), rồi mới làm.
- Cách đo: test chạy từng cặp chuyển với khung xương thật ở 60 khung/s. Ngưỡng đề xuất: chân thấp nhất cách nền không quá 2 cm (trừ nhảy); chân đang chạm không trượt quá 3 cm; gối không đổi quá 8° trong một khung. Đo mức hiện tại trước, ngưỡng nào không đạt nổi thì báo lại chứ không tự nới. Clip Tripo không vào git: đo tại máy, test trong git dùng clip tổng hợp.

## e. Không làm đợt này

- Không tạo clip hay model mới; không Tripo.
- Không cho model ngôn ngữ tự lên kế hoạch hành vi, không thêm thẻ điều khiển mới.
- Không giao diện chỉnh tính cách; không viết hồ sơ ngoài hai nhân vật trên.
- Không đụng ánh sáng, filter canvas, cỡ nhân vật, giọng đọc, trình tự ngủ và thức của Cốc.

## f. Đã làm và số đo (23/12/2026)

Đo trên widget thật, đồng hồ ảo 60 Hz; chân là cổ chân thấp nhất so với dáng đứng.

- Nhánh `lead/r19-tay-theo-dang` (f6d148706) đã trộn, số đo chân là sau khi trộn.
- Nhánh `lead/r19-dong-tac-2` (bc90abfba) đã trộn; công tắc tự đi lại của nó bị xoá cùng phần lang thang.
- `voice:state`, `voice:user_text`, `voice:reply_clause` (kèm `emotion`, `action` tuỳ chọn) đã nối ở `composables/useVoiceTurnEvents.ts`. Khi có mệnh đề, cử chỉ tay theo chữ, không theo từng đoạn khẩu hình.
- Lõi báo mệnh đề và `idle` lúc gửi xong, không phải lúc loa phát: mỗi mệnh đề được giữ tới khi gói tiếng `seq_id` của nó tới lượt phát, rồi mới thành cử chỉ, cảm xúc, hành động. Chen ngang hay xả loa thì bỏ phần chưa phát. "Đang nói" theo loa, không theo `voice:state`.
- "Đang nghe" lấy từ `voice:state`; thiếu thì từ tiếng người dùng (`userSpeaking` ở `composables/useVoicePipeline.ts`), không phải micro đang mở.
- Cử chỉ đáp lại (`console`, `apologize`, `relief`, `startle`, `chuckle`) tới lúc còn đang nghe hay nghĩ thì để dành tối đa 15 s.
- Vào suy nghĩ (`utils/avatarDirectorRuntime.ts`): cử chỉ đụng tay còn chạy dở hay đang đợi thì nhả ngay, gật/lắc/nghiêng đầu giữ; dáng đứng chờ theo tâm trạng tắt trong lúc nghĩ (dáng vui đang rút thì đứng ở tư thế đang có), để hai tay không dang ra trước khi vào dáng chống cằm.
- Đang nghe, nghĩ, chờ xác nhận mà không nói thì nét vui, buồn, giận, ngạc nhiên nhường cho nét của trạng thái trong 0,5 giây và miệng khép; hết trạng thái mà tâm trạng còn hạn thì trở lại. Đang nói giữ như cũ. Nhãn cảm xúc gửi cốc không đổi (`StateFaceYield` trong `utils/avatarEmotionLayer.ts`).
- Vừa bật nghĩ, trước khi tay đưa lên (mốc 2 giây giữ nguyên): mắt liếc lên chếch, đầu nghiêng khẽ chừng 5 độ, mày hơi nhướng (`utils/conversationalBehavior.ts`).
- Bắt đầu nghe hay chờ xác nhận: cử chỉ không diễn được lúc đó (ngó quanh, vuốt tóc, vươn vai…) nhả ngay, dáng chờ theo tâm trạng tắt, mắt không liếc chơi; đầu cộng mắt lệch ngang không quá 12 độ (`utils/avatarDirectorRuntime.ts`). Tay đang giơ cao thì hạ mất gần 1 giây.
- Đường worker (OffscreenCanvas) và đường luồng chính cho cùng 18 quyết định với cùng kịch bản.
- Đi bộ (`WalkFootLock`, `composables/footPlantIK.ts`):

| | Bellatrix 0.2.5 | Taygeta v3b |
|---|---|---|
| Chân trụ so với nền, trước | −3,9 đến +0,8 cm | −4,5 đến +0,4 cm |
| Chân trụ so với nền, sau | −0,05 đến +0,04 cm | −0,03 đến +0,15 cm |
| Trượt chân trụ, trước (trung vị, lớn nhất) | 9,1 và 11,6 cm | 10,1 và 11,9 cm |
| Trượt chân trụ, sau (lớn nhất cả pha, bỏ 2 khung đầu cuối) | 0,2 cm | 0,2 cm |

  Nguyên nhân: clip đi không biết cỡ chân và bề rộng màn hình; chân trong clip lùi khoảng 60% quãng gốc nhân vật tiến.
- Đi xem thẻ rồi về: lệnh `về-chỗ-cũ` không hết hạn theo giờ, đợi hết nghe, nghĩ, nói, chờ xác nhận thêm 1,5 s mới đi; kéo nhân vật hoặc người dùng ra lệnh đi chỗ khác thì bỏ và chỗ mới là chỗ họ đặt (`utils/widgetStage.ts`). Trước đó lệnh về bị xoá sau 30 s nên câu đáp dài làm Lyra đứng lại cạnh thẻ.
- Khung chat mở ra mà che nhân vật thì khung lùi sang trái (`chatShiftPx`); người dùng đã tự kéo khung thì để yên. Chỉ tính lại lúc khung vừa mở hoặc khi Lyra đã đứng yên (tâm lệch dưới 4 px qua hai lần đo), không tính khi đang gõ hay đang kéo, lệch một bậc 16 px mà chưa đè thì giữ nguyên.
- **Đã thử chưa được:** cho `StandingFootPlant` neo ngay khung dừng đi (nhận chỗ khoá đi đang giữ): Taygeta nhô tối đa 2,11 cm so với 1,54 cm, nên đã bỏ. Đỉnh nhô xuất hiện khi một chân bước thu về trong lúc chân kia đang cao hơn sàn; số đo giữa hai lần chạy còn lệch nhau (Bellatrix 0,54 và 1,30 cm).
- **Còn ngoài ngưỡng:** khoảng 1 s sau khi dừng, hai chân bước thu về dáng đứng, cổ chân thấp nhất dao động −0,7 đến +1,6 cm; gối đổi tới 9,6° một khung khi đi (ngưỡng đề xuất 8°). Trượt chân đo theo phương ngang màn hình, không đo chiều sâu.
- Cổ tay: `console`, `fix_sleeve`, `chuckle`, `think_curious` có vài khung bàn tay ở trước người dưới mức hông + 5 cm khi đưa tay lên (sâu nhất −4 cm). Clip đã được duyệt nên chưa loại.
- Chưa làm: test đo từng cặp chuyển động tác trong git; biên độ clip trên 1,0.

## g. Động tác lúc đứng yên (23/12/2026)

- **Clip:** `scripts/avatar-clips/clips_c.py` dựng `lyra_idle_*`; khoá trong app là `fidget_*`. Gồm nghe nhạc (bản tai nghe đội đầu và bản đeo cổ cho Taygeta), thổi tóc, chắp tay sau lưng, vẽ mũi giày, đón bướm, xoay cổ, ngân nga, ngắm móng. Ngồi ngắm hoa đã thử, chưa đủ đẹp nên không đưa vào.
- **Lịch** (`utils/avatarIdleVariety.ts`, gọi từ `utils/avatarDirectorRuntime.ts`): 14-28 s một động tác, không trùng ba cái gần nhất, xen `shift_weight`, `look_around`, `small_stretch`, `fix_sleeve`, `tuck_hair`. Khi model có clip `fidget_*`, lịch này thay phần cử chỉ rảnh của bộ điều phối; cử chỉ theo trời vẫn như mục c. Bellatrix ưa chắp tay, ngân nga, xoay cổ; Taygeta ưa nghe nhạc, vẽ mũi giày, đón bướm.
- **Thưa đi:** đang gõ hay rê chuột thì gấp đôi và chỉ việc nhỏ; máy từ 4 nhân trở xuống, bật giảm chuyển động hoặc vắng người 10 phút thì gấp ba. Đang buồn hoặc lo thì không nghe nhạc, ngân nga, đón bướm. Đang ngủ thì không có gì.
- **Dừng:** nghe, nghĩ, nói, chờ xác nhận, bị kéo, gửi chữ hay gõ phím thì nhả `fidget_*` ngay.
- **Tóc:** `utils/avatarHairBlow.ts` đẩy gió vào chuỗi lò xo mái giữa trán đúng lúc clip thổi, rồi trả lại giá trị cũ.
- **Bướm:** `utils/avatarButterfly.ts` vẽ con bướm thật (một lưới, tạo khi cần, giải phóng khi xong), đậu lên đầu ngón trỏ; đồng hồ là kênh `ih` thô của clip.
- **Giới hạn:** worker không có `matchMedia` nên "giảm chuyển động" chỉ có tác dụng ở đường dự phòng; phím gõ ngoài cửa sổ LIVA không thấy được.
- `tilt_curious` không còn phát lúc rảnh vì clip mang preset `surprised`, làm miệng há.
