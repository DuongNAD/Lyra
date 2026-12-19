---
title: "Đối chiếu hỏi đáp GPT Astra về Cốc Lyra và 3D (19/12/2026): kiểm chứng, lọc trùng, đề xuất R12"
updated: 2026-12-19
commit: 0903071c
status: living
---

# Đối chiếu hỏi đáp GPT Astra về Cốc Lyra và 3D (19/12/2026)

Sau [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md), lead viết 5 câu hỏi nghiên cứu cho phiên GPT 6.3 Astra (ChatGPT), cũng là phiên đã viết bản đánh giá ngoài. Chủ dự án tự gửi câu hỏi. Bản trả lời dài 753 dòng và đọc mã trên `origin/main` @ `5b7b62b4`. Nó chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm các khẳng định chính của bản trả lời về mã và tài sản;
- lọc đề xuất với lộ trình, với [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) (`R11-1…R11-9`) và với kho thẻ hub đợt 19/12;
- giữ phần mới thành `R12-1…R12-8`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), chỉ hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N84` và `N85`.

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_2026-12-19`. Gồm 5 câu: kênh miệng và khép môi khi cười; chạy liên tục 8 giờ; lệch tiếng và môi; đường găng tới 28/02/2027; đối chiếu hai đường dựng avatar;
  - bản trả lời: `HOI_DAP_ASTRA_2026-12-19`.
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn một nhãn (mã), (nguồn) hoặc (ước).
  - Mọi ngưỡng và thời lượng gắn nhãn (ước) chỉ là điểm bắt đầu để thử, **chưa đo**.
  - Các khối Vitest trong bản trả lời chưa chạy. Một khối gọi tới mô-đun chưa tồn tại.
- **Đối chiếu với:**
  - mã trên `main` @ `0903071c`. Bản này chỉ khác `5b7b62b4` trong `docs/`, nên số dòng bản trả lời dẫn vẫn đúng;
  - hai tệp `bellatrix-0.2.5-pi.vrm` và `bellatrix-0.2.5-can-mat.vrm` trên máy Mac;
  - các gói đã cài trong `node_modules` ở thư mục gốc;
  - [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md);
  - kho thẻ hub `test_runs/pool_2026-12-19.md`, Mạch D (`KA75`–`KA81`).
- **Nguồn ngoài** gồm đặc tả VRM 1.0, Web Audio, ITU-R BT.1359-1, EBU R37, tài liệu của PipeWire, Mesa và Chrome. Lead chưa mở lại từng nguồn. Chỉ các khẳng định về mã và tài sản ở §2 đã được kiểm.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| A1 | `package-lock.json` khoá `@pixiv/three-vrm-core` ở 3.5.2 và `three` ở 0.184.0; thư mục gốc trên máy cài 3.5.5 | **Đúng.** Bản trả lời đọc mã 3.5.2 từ một worktree cũ và ghi rằng các vùng mã dùng ở Câu 1 trùng với 3.5.5 | Khối `node_modules/three` và `node_modules/@pixiv/three-vrm-core` trong `package-lock.json`; tệp `package.json` của gói đã cài trên Mac |
| A2 | Hệ số chặn của nhóm miệng và nhóm chớp mắt là `max(0, 1 − tổng mức chặn)`, cộng dồn trên mọi biểu cảm. `blend` chặn theo trọng số, `block` chặn hết khi trọng số lớn hơn 0 | **Đúng** ở bản 3.5.5 đã cài: hàm `_calculateWeightMultipliers` của `VRMExpressionManager` trừ dần `overrideMouthAmount` của từng biểu cảm rồi kẹp về 0 | Mã thư viện trong `node_modules`, đọc ngày 19/12 |
| A3 | Ở Bellatrix 0.2.5, cả năm preset cảm xúc có `overrideMouth: none`. `happy` có `overrideBlink: block` và làm biến dạng trực tiếp `FaceMouth`, `FaceSkin`, `FaceEyelids` | **Đúng** cho cả `0.2.5-pi` (SHA-256 bắt đầu `a07a1fbfc6ee`) và `0.2.5-can-mat` (`beb23eebce03`). **Hệ quả:** chú thích của trần 0,45 nói preset cảm xúc "thường đặt `overrideMouth: "blend"`", nên khẩu hình bị nhân với (1 − trọng số cảm xúc). Với Bellatrix 0.2.5 không có phép nhân đó. Thay vào đó, `happy` cộng biến dạng của chính nó vào lưới miệng, nên môi có thể hở dù năm nguyên âm bằng 0 | Đọc phần `VRMC_vrm` trong JSON của hai tệp trên Mac; `liva-ui/src/utils/avatarEmotionLayer.ts#SPEAKING_EMOTION_CAP` |
| A4 | Trọng số cảm xúc cuối cùng bằng mẫu clip cộng phần hội thoại có giới hạn, nên tổng có thể vượt 0,45 khi đang nói | **Đúng.** Trần 0,45 chỉ áp lên phần hội thoại; phần clip được cộng thêm | `liva-ui/src/utils/avatarVrmaChannels.ts#blendVrmaExpressions` |
| A5 | Khi có chớp mắt, app đổi `overrideBlink` của các preset cảm xúc từ `block` sang `blend` và không đổi lại | **Đúng, và có chủ ý** theo chú thích trong mã: để vẫn chớp mắt tự nhiên khi `happy` nhỏ. Chỉ cần một test ghi lại hành vi này | `liva-ui/src/utils/avatarVrmaChannels.ts#applyVrmaChannelsToVrm` |
| A6 | App không nghe `webglcontextlost` hay `webglcontextrestored`, và không dùng `outputLatency`, `baseLatency`, `getOutputTimestamp` | **Đúng:** `git grep` trong `liva-ui/src` không ra kết quả nào. three.js 0.184 tự đăng ký hai sự kiện kia, gọi `preventDefault()` và khởi tạo lại trạng thái GL. Nhưng app không biết chuyện đó và không kiểm xem khung có thật sự vẽ lại không | `git grep` trên `0903071c`; `WebGLRenderer.js` của three 0.184 trong `node_modules` |
| A7 | Trang Cốc không tự nối lại với bridge khi WebSocket cục bộ đóng | **Đúng.** Khi kết nối đóng, trang chỉ chuyển sang `disconnected`. `connect()` chỉ được gọi một lần lúc gắn trang. Lệnh `reconnect` trong `CupTransport.ts` là yêu cầu bridge nối lại tới PC, không phải để trang nối lại bridge. Bridge chạy dưới systemd với `Restart=on-failure` nên tự dậy lại, nhưng trang không theo. Lead kiểm thêm: mỗi lần khởi động, bridge sinh token phiên mới và chèn vào thẻ meta của trang, nên sau khi bridge khởi động lại, nối lại bằng token cũ sẽ bị từ chối. Bản trả lời đã lường trước điều này ("nếu token đã đổi, lấy lại từ bootstrap cục bộ hợp lệ") | `liva-ui/src/cup/CupTransport.ts:491-499`, `liva-ui/src/cup/CupApp.vue:1619-1626`, `deploy/cup/liva-cup-bridge.service`, `crates/liva-cup-bridge/src/store.rs#generate_session_token` |
| A8 | Nhánh ngủ dọn mic và tiếng nhưng không xoá hàng mốc khẩu hình của engine; nhánh ngắt lời và nhánh `flush` thì có | **Đúng.** Nhánh ngủ gọi `speaker.flush()`; hai nhánh kia gọi thêm `engineRef.value?.flush?.()` | `liva-ui/src/cup/CupApp.vue:1170-1194`, `liva-ui/src/cup/CupApp.vue:1524-1531`, `liva-ui/src/cup/CupApp.vue:1554-1563` |
| A9 | `deploy/cup/soak.sh` nhận `--minutes`, `--interval`, `--samples`, `--fail-on-throttle`, nên chạy được 8 giờ chỉ bằng cờ | **Đúng phần cờ.** Bản trả lời còn nói mốc lấy mẫu trôi dần vì thời gian đọc cảm biến cộng dồn. Đó là suy luận, chưa đo | `deploy/cup/soak.sh` |
| A10 | `LIVA_LIPSYNC` mang giá trị không nhận ra thì khẩu hình âm vị bị tắt | **Đúng** (nhánh `Some(_) => false`) | `liva-native-core/src/tts/viseme.rs#lipsync_enabled_from` |
| A11 | Vi biểu cảm khác nhau giữa hai đường dựng | **Đúng.** Đường worker: đích 0,35, giữ 1 s, dừng khi `isAudioActive`. Đường dự phòng: đích ngẫu nhiên 0,2–0,5, giữ 0,5–1,5 s, dừng khi `lipSyncActive`. Cùng một chuỗi sự kiện sẽ không cho ra cùng một khuôn mặt | `liva-ui/src/workers/avatarWorker.ts#updateMicroExpressions`, `liva-ui/src/composables/use3DModel.ts:2026-2076` |
| A12 | Đường worker có nhánh "có mốc khẩu hình nhưng chưa có RMS": nguyên âm khớp mốc lên 0,85, `nil` về 0. Đường dự phòng phải có analyser mới vào được nhánh âm thanh | **Đúng phần worker.** Phần đường dự phòng chưa kiểm | `liva-ui/src/workers/avatarWorker.ts:1234-1257` |
| A13 | Ngưỡng lệch tiếng và hình (dương = tiếng sớm): ITU-R BT.1359-1 bắt đầu nhận ra ở +45/−125 ms, chấp nhận được tới +90/−185 ms; EBU R37 cho đầu ra phát sóng +40/−60 ms | **Khớp số liệu lead biết. Chưa mở văn bản gốc để đối chiếu** | Bản trả lời, Câu 3 |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Giữ K212 làm mặc định. Chỉ thử cho kênh miệng của clip chạy lúc im lặng, sau một cờ: trần tổng 0,30, mờ dần tối đa 80 ms trước lượt nói. Bị ngắt lời thì miệng về trung tính ngay | `R11-3` | Trùng. Các con số là điểm bắt đầu thử cho `R11-3`, chưa đo |
| 1 | Tách nụ cười trong model thành phần "cười khép" (khoé miệng, má, mắt) và phần "mở miệng". App tắt phần mở đúng lúc khép môi | `R11-7` chỉ thêm ô đo vào `KA59`; `KA77` trên hub đo khe môi khi cười | **Một phần** → `R12-4` |
| 1 | Lý do của trần 0,45 không đúng với Bellatrix 0.2.5 (A3); tổng cảm xúc có thể vượt trần (A4) | Không có | **Mới** → `R12-3` |
| 1 | Bộ test hợp đồng `overrideMouth`/`overrideBlink` gọi thẳng three-vrm-core, và test giữ nguyên K212 | Chưa có test ở mức thư viện | **Mới**, gộp vào `R12-3` |
| 1 | Truyền loại phụ âm (/m b p/ khác /f v/) qua Body Link | Không có | Không lấy lúc này (§6) |
| 2 | Trang Cốc tự nối lại bridge (A7) | Không có. Phía bridge đã có nối lại tới PC | **Mới** → `R12-1` / `N84` |
| 2 | Xử lý mất ngữ cảnh WebGL ở cả hai đường dựng (A6) | Không có | **Mới** → `R12-2` / `N85` |
| 2 | Nhánh ngủ xoá hàng mốc khẩu hình của engine (A8) | Không có | **Mới** → `R12-5` |
| 2 | Phép thử rò bộ nhớ bằng Chrome headless với `cup.html?mock=1`: 90 phút cho mỗi đường dựng, chụp heap qua CDP | `KA78` trên hub đo heap 60 phút trên Mac, chưa tách hai đường | **Một phần** → `R12-6` |
| 2 | Kịch bản 8 giờ chia theo từng giờ, dữ liệu ghi mỗi phút, ngưỡng đạt và ngưỡng hỏng | `N83` | Trùng. Bản trả lời là bản nháp kịch bản cho `N83` |
| 3 | Không trừ thẳng `outputLatency`; dùng `getOutputTimestamp()`, nút chỉnh lệch theo từng thiết bị, hiệu chuẩn bằng ít nhất 20 cặp chớp hình và tiếng bíp | `R11-4` chỉ đo; `KA79` trên hub đọc `outputLatency` trên Mac | **Một phần** → `R12-7` |
| 4 | Đường găng, ba rủi ro, thứ tự thu hẹp phạm vi | Mốc 4 của lộ trình | Không thành việc; tóm tắt ở §5 |
| 5 | Phát lại cùng một chuỗi sự kiện qua hai đường dựng, so từng khung; thứ tự tách mã chung A–G | `R11-6`; `KA81` đã chuyển sang GPT | **Một phần** → `R12-8` |

Tóm lại: 2 việc trùng, 4 việc trùng một phần, 5 việc mới (ba trong số đó gộp chung vào `R12-3`), 2 việc không lấy.

## 4. Đề xuất R12

`R12-1` và `R12-2` đứng đầu vì ba lý do:

- Cả hai thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng).
- Cả hai chặn thẳng `N83`: lượt 8 giờ có rút PC, khởi động lại bridge, ngủ rồi thức.
- Cả hai làm và kiểm được ngay, không chờ phần cứng.

Hai đề xuất thuộc loại đo lường (`R12-6`, `R12-8`) đã có chỗ ở `KA78` và `R11-6`.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R12-1 | Trang Cốc tự trở lại kết nối với `liva-cup-bridge` khi WebSocket cục bộ đóng. Yêu cầu: chỉ một vòng thử tại một thời điểm, backoff có trần, bỏ callback của kết nối cũ, dừng khi tháo trang, không thử mãi bằng token đã bị từ chối. Khi bridge khởi động lại thì token đổi, nên trang phải lấy được token mới; cách lấy cần chọn trước khi làm | Sửa mã và test: không. Thử khởi động lại bridge thật: cần Pi | Lấy lên lộ trình: **`N84`** |
| R12-2 | Xử lý mất và khôi phục ngữ cảnh WebGL ở cả `avatarWorker.ts` lẫn `use3DModel.ts`. Chỉ xoá cảnh báo sau một khung vẽ được. Tháo listener trước khi chủ động huỷ renderer | Không: Chrome trên Mac thử được bằng `WEBGL_lose_context` | Lấy lên lộ trình: **`N85`** |
| R12-3 | Sửa chú thích của trần 0,45 theo A3. Đo lại xem trần còn giữ được bao nhiêu biên độ khẩu hình khi preset là `overrideMouth: none`. Thêm test hợp đồng override ở mức thư viện và test giữ nguyên K212 | Không | Chờ; ghép với số đo của `KA77` |
| R12-4 | Tách nụ cười trong model thành "cười khép" và "mở miệng", để môi khép được ở /m b p/ khi đang cười; app quyết định thời điểm | Không, nhưng phải sửa model trong Blender | Chờ chủ dự án. Tài sản 3D để ngoài git; PR chạm mã avatar để Draft |
| R12-5 | Nhánh ngủ gọi `flush` của engine giống nhánh ngắt lời | Không | Chờ. Việc nhỏ, có thể làm cùng `N84` hoặc `N85` |
| R12-6 | Phép thử rò bộ nhớ headless trên Mac, mỗi đường dựng một lượt, có đối chứng âm (cố ý giữ lại một texture để xem phép thử có bắt được không) | Không | Chờ; nối tiếp `KA78`, chuẩn bị cho `N83` |
| R12-7 | Đồng hồ trình chiếu dùng `getOutputTimestamp()`. Nút chỉnh lệch theo từng thiết bị đặt trên trang cấu hình, vì màn cốc không cảm ứng. Hiệu chuẩn bằng chớp hình và tiếng bíp | Loa Mac dùng được; loa cốc chưa về | Chờ; mở rộng `R11-4`, dùng số đo của `KA79` |
| R12-8 | Phát lại từng khung qua hai đường dựng. Ưu tiên ba khác biệt đã thấy: vi biểu cảm (A11), nhánh chưa có RMS (A12), đường `flush` | Không | Chờ; mở rộng `R11-6`. Chỉ thêm test trước khi tách mã chung |

## 5. Nhận định về hạn 28/02/2027

Phần này tóm tắt nhận định của bản trả lời. Lead chưa kiểm.

- **Kết luận của bản trả lời:** có thể kịp, nhưng chưa đủ bằng chứng để cam kết trọn Mốc 4. Điểm chưa biết lớn nhất là thời gian còn lại sau khi có một bộ cốc lắp được, đo được và lặp lại được.
- Bản trả lời tự rút lại đề xuất chốt hình ngày 10/01/2027 của bản đánh giá trước. [Tài liệu 22 §5](./22-doi-chieu-danh-gia-ngoai-coc-3d.md#5-không-lấy-từ-bản-đánh-giá) vốn đã không lấy đề xuất đó.
- **Ba rủi ro lớn nhất:** linh kiện và vỏ lắp không khớp; giọng nói, quạt và việc ngắt lời ảnh hưởng lẫn nhau; lỗi chỉ lộ ra sau nhiều giờ chạy.
- **Thứ tự thu hẹp phạm vi nếu thiếu thời gian:**
  1. giữ `N43` tắt;
  2. hoãn thay đồ, biến thể model và clip mới;
  3. hoãn `N42`, chỉ khi bản giao chỉ dùng phần cứng có AEC;
  4. thu hẹp số biến thể câu của `N44`.
- **Không nên cắt:** xác minh model (`N82`), quyền riêng tư của mic, hành vi an toàn khi mất kết nối, kiểm nhiệt, thời lượng của `N83`.
- Đây là gợi ý để chủ dự án cân nhắc. Lộ trình không đổi hạn hay phạm vi của Mốc 4.

## 6. Không lấy từ bản trả lời

- **Tên các mô-đun và script mới** (`avatarMouthPolicy.ts`, `avatarPresentationClock.ts`, `cupAvCalibration.ts`, `avatarContextRecovery.ts`, `cup-soak-observer`, `cup-memory-test`…) chỉ là gợi ý đặt tên. Người làm việc tự chọn cấu trúc.
- **Các ngưỡng gắn nhãn (ước)** chưa thành điều kiện nghiệm thu cho tới lần đo đầu. Gồm: trần 0,30; mờ dần 80 ms; lệch trung vị ≤ 20 ms và p95 ≤ 40 ms; heap tăng tối đa max(10 MiB, 10 %); PSS tăng tối đa 15 %; phục hồi trong 10 s; dung sai đối chiếu 0,0001 và 0,05°. Ngoại lệ duy nhất: `N85` dùng tạm 10 s làm ngưỡng và ghi rõ là ngưỡng tạm.
- **Thêm trường loại phụ âm vào Body Link v1.** Việc này cần thương lượng khả năng giữa hai đầu và test tương thích. Chỉ cân nhắc nếu `R12-4` không đủ.
- **Phân việc theo máy** (Mac làm công cụ đo, Windows làm phần Rust): đã chia theo thẻ trên hub.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N84`, `N85` và Mốc 4
- [22-doi-chieu-danh-gia-ngoai-coc-3d.md](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) — đề xuất `R11`, nguồn của 5 câu hỏi
- [19-lo-trinh-avatar-3d.md](./19-lo-trinh-avatar-3d.md) — lộ trình 3D; `R12-3`, `R12-4`, `R12-8` thuộc mạch này
- [10-body-link-spec.md](./10-body-link-spec.md) — giao thức giữa cốc và LIVA
