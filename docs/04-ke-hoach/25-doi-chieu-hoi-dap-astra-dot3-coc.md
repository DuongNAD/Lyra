---
title: "Đối chiếu hỏi đáp GPT Astra đợt 3 về Cốc Lyra (19/12/2026): kiểm chứng, lọc trùng, đề xuất R14"
updated: 2026-12-19
commit: 0903071c
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 3 về Cốc Lyra (19/12/2026)

Khi viết [tài liệu 24](./24-doi-chieu-hoi-dap-astra-dot2-coc.md), lead kiểm lại trên mã điều [tài liệu 17](./17-kho-khan-tung-phan-lyra.md) đã nêu: Cốc lắp kín chưa có cách nào gọi Lyra. Vì vậy lead viết thêm 3 câu hỏi cho phiên GPT 6.3 Astra (ChatGPT):

1. gọi Lyra trên Cốc lắp kín: bộ dò từ đánh thức chạy ở đâu trên Pi, âm đi đường nào (`N86`, `N40`, `N44`);
2. kiosk tự hồi khi Chromium chết hoặc treo (bổ sung cho `N84`, `N85`);
3. dò hướng mặt người xem trên Pi (`N43`).

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 568 dòng, đọc mã trên `origin/main` @ `0903071c`, và chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm các khẳng định chính của bản trả lời về mã, và mở lại bốn nguồn ngoài có số liệu;
- lọc đề xuất với lộ trình và với [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md), [tài liệu 23](./23-doi-chieu-hoi-dap-astra-coc-3d.md), [tài liệu 24](./24-doi-chieu-hoi-dap-astra-dot2-coc.md);
- giữ phần mới thành `R14-1…R14-8`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N88` và `N89`. `R14-3` thành `N90` theo ngoại lệ hạn mức về an ninh ở [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), vì nó là quyền riêng tư của mic. Các hàng `N43`, `N44`, `N84` và `N86` được thêm ghi chú.

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_DOT3_2026-12-19`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT3_2026-12-19`.
- **Bốn chỗ bộ câu hỏi nói chưa đúng**, bản trả lời đọc mã và chỉ ra:
  - chỉ nhắc model "Hey Liva", bỏ sót model "Hey Lyra" đã có trong manifest (C1);
  - nói trang Cốc tắt AEC/NS/AGC của trình duyệt, trong khi việc tắt có điều kiện (C2);
  - nói chính sách Chromium chỉ cho trang loopback dùng camera, trong khi tệp chính sách chỉ miễn hỏi cho trang đó (C12);
  - nói chưa ai gọi `notify_pairing_wake`, trong khi test có gọi; chỉ là chưa có bộ dò thật nào gọi (C6).
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn một nhãn (mã), (nguồn) hoặc (ước).
  - Mọi ngưỡng, thời lượng, tần số và giới hạn số lần gắn nhãn (ước) đều **chưa đo**.
  - Mẫu unit systemd, đoạn autostart labwc, định dạng tệp sức khỏe và tên dịch vụ mới là đề xuất, chưa chạy trên máy nào.
- **Đối chiếu với:** mã trên `main` @ `0903071c` (`origin/main` chưa đổi lúc kiểm).
- **Nguồn ngoài:** bản trả lời dẫn tài liệu systemd, labwc, Raspberry Pi, PipeWire, XMOS và Seeed, Chromium, Wyoming, Home Assistant, Rhasspy, OVOS, OpenCV Zoo, MediaPipe, Arm. Lead chỉ mở lại bốn nguồn có số liệu hoặc kết luận dùng tới (C18). Các nguồn còn lại chưa mở lại.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| C1 | Manifest có `wake_lyra_best_medium.onnx`, mô tả là "Hey Lyra", chưa phải "Lyra ơi" | **Đúng.** Model tự train cục bộ (C28c), chỉ bật khi tự chọn, ngưỡng đặt tay 0,85. Ghi chú trong manifest có số báo nhầm đo trên tập giữ lại. Giấy phép `unknown`, không có `url`. Đường thử tạm này gần với tên Lyra hơn "Hey Liva" | `data/models-manifest.json:511-517` |
| C2 | Trang chỉ tắt cả ba bộ xử lý âm của trình duyệt khi khai báo có AEC phần cứng; nhánh dự phòng bật `echoCancellation`. Chỗ gọi `getUserMedia` không ghim `deviceId` | **Đúng.** Phần `deviceId` đã có ở `N87` | `liva-ui/src/cup/cupMicAecPolicy.ts#buildCupMicAudioConstraints`; `liva-ui/src/cup/cupMicCapture.ts:290-295` |
| C3 | Nhánh ngoại tuyến của chính sách thu không kiểm `isSleeping` | **Đúng.** Khi PC mất nối, cờ ngoại tuyến bật và sidecar đang chạy, trang thu cả lúc màn ngủ. Có thể là chủ ý (lệnh cục bộ vẫn chạy khi màn tối), nhưng chưa có chỗ nào ghi chính sách này | `liva-ui/src/cup/cupOfflineMicPolicy.ts:105-111` |
| C4 | Bấm nhanh nút trên màn khi đang tắt mic cục bộ thì vào chế độ nói | **Đúng**, nhưng không mở được mic khi bridge đang tắt mic: trang tính chế độ thực từ trạng thái của bridge trước, và bridge chặn khung `MIC_IN` khi tắt mic | `liva-ui/src/cup/cupTalkButton.ts:75`; `liva-ui/src/cup/CupApp.vue:574-575`; `crates/liva-cup-bridge/src/local_ws.rs:524-527` |
| C5 | Bridge chỉ giữ `MIC_IN` cục bộ khi đồng thời `Unpaired` và `paired: false`. Có kênh ngoại tuyến thì âm được chép sang sidecar cả khi đang nối PC | **Đúng.** Các trạng thái khác (đang nối lại, đã ghép đôi) đi vào `RelayFromWeb` | `crates/liva-cup-bridge/src/local_ws.rs:528-559` |
| C6 | Có lệnh `PairingWakeDetected` từ trang và test có gọi `notify_pairing_wake` | **Đúng.** Không có chỗ nào trong `liva-ui` gửi lệnh này | `crates/liva-cup-bridge/src/protocol.rs:178`; `crates/liva-cup-bridge/src/local_ws.rs:644`; `crates/liva-cup-bridge/tests/pairing_camera_gate.rs:801`; `crates/liva-cup-bridge/src/lib.rs#notify_pairing_wake` |
| C7 | Nút đế đổi trạng thái tắt mic trong RAM trước rồi mới ghi tệp; ghi lỗi chỉ cảnh báo. Thiếu tệp thì nạp `false`, đọc lỗi thì nạp `true` | **Đúng.** **Hệ quả (lead suy ra):** bấm tắt mic mà ghi tệp lỗi, sau đó bridge khởi động lại, thì tệp cũ (mic mở) được nạp và mic mở lại không cần ai bấm. Điều này trái luật "khởi động lại không được tự mở mic" ở câu 2 của bộ câu hỏi | `crates/liva-cup-bridge/src/mute.rs:459-467`; `crates/liva-cup-bridge/src/store.rs#load_mic_muted`; `crates/liva-cup-bridge/src/lib.rs:426-436` |
| C8 | Bộ thực thi âm lượng ngoại tuyến gọi thẳng `wpctl ... @DEFAULT_AUDIO_SINK@` dưới tài khoản hệ thống, nên có thể không thấy đúng phiên PipeWire của kiosk | **Đúng phần mã.** Unit chạy `User=liva` với `ProtectHome=true`. Theo `systemd.exec(5)`, tuỳ chọn này che cả `/run/user`, nơi có socket PipeWire của phiên kiosk. Mã không đặt `XDG_RUNTIME_DIR`. Phần dò sink và nguồn thu mặc định của `health` cũng gọi `wpctl` theo cùng cách. Test chỉ dùng bộ thực thi giả. **Lead suy ra:** trên cốc cài theo unit hiện tại, lệnh âm lượng của `N44` và phần dò thiết bị gần như chắc không chạy. Chưa thử trên Pi | `WpctlVolumeExecutor` và `crates/liva-cup-bridge/src/offline_mode.rs#build_wpctl_args`; `crates/liva-cup-bridge/src/health.rs#probe_system_default_node_name`; `deploy/cup/liva-cup-bridge.service:8`; `deploy/cup/liva-cup-bridge.service:27`; `crates/liva-cup-bridge/tests/offline_mode_sidecar.rs:206` |
| C9 | `WAIT_SECS` là số vòng thử, không phải số giây; có thể chờ tới gần 90 s | **Đúng**, và nặng hơn bản trả lời nói. Script bật `set -euo pipefail`. Quá 30 vòng thì `wait_for_bridge` trả lỗi, script dừng trước khi mở Chromium, và autostart XDG không chạy lại. Thời gian chờ thực từ khoảng 30 s (bridge chưa nghe cổng, `curl` lỗi ngay) tới khoảng 90 s (mỗi lần `curl` hết 2 s), trong khi thông báo lỗi ghi "30s". **Hệ quả:** khởi động chậm là màn đứng ở desktop cho tới lần đăng nhập sau. [Tài liệu 17](./17-kho-khan-tung-phan-lyra.md) (đính chính A14) đã ghi kiosk thoát sau 30 s | `deploy/cup/kiosk-autostart.sh:2`; `deploy/cup/kiosk-autostart.sh:27`; `deploy/cup/kiosk-autostart.sh:67-76`; `deploy/cup/kiosk-autostart.sh:101` |
| C10 | Không có vòng mở lại hay watchdog nào cho Chromium; không có tín hiệu báo trang còn vẽ | **Đúng.** Lead tìm trong `install.sh`, `kiosk-autostart.sh`, `update.sh`, `RUNBOOK.md` của `deploy/cup/`: không có | `deploy/cup/install.sh:16` |
| C11 | Token phiên giữ `readonly` trên từng đối tượng transport, nên nối lại bằng cùng đối tượng vẫn dùng token cũ | **Đúng.** `N84` phải dựng transport mới hoặc dùng nguồn token đổi được | `liva-ui/src/cup/CupTransport.ts:366` |
| C12 | Tệp chính sách Chromium chỉ có `VideoCaptureAllowedUrls`. Thiếu `VideoCaptureAllowed: false`, trang ngoài danh sách vẫn có thể xin quyền camera | **Đúng phần mã.** Nghĩa của hai chính sách lấy từ mô tả chính sách của Chromium mà bản trả lời dẫn; lead chưa mở lại. Trên kiosk chỉ mở một trang loopback nên tác động thực nhỏ | `deploy/cup/chromium-policies/liva-cup-media.json:2-4` |
| C13 | Worker dò mặt chạy GPU, chế độ ảnh tĩnh, tối đa 1 mặt, có blendshape, và gán độ tin cậy cố định 0,95 | **Đúng.** Chưa có đầu vào nhiều người thật cho logic chọn người của mô-đun thị sai | `liva-ui/src/workers/faceTrackingWorker.ts:81-85`; `liva-ui/src/workers/faceTrackingWorker.ts:138` |
| C14 | Hình chiếu có thể nhảy về giữa trong một khung khi có người thứ hai hoặc mất mặt | **Đúng.** `active` tắt ngay khi có lý do hạ thị sai, dù trọng số đang giảm dần. Worker nhận `active: false` thì bỏ hình chiếu lệch trục. Trang cũng đặt hướng nhìn về `(0, 0)` ngay khi đèn camera tắt | `liva-ui/src/cup/cupParallaxWiring.ts#buildCameraParallaxPayload`; `liva-ui/src/workers/avatarWorker.ts:2103`; `liva-ui/src/cup/CupApp.vue:847-852` |
| C15 | Hằng số camera trong mã (102°/67°) trùng Camera Module 3 Wide. Lắp bản thường mà giữ nguyên thì sai khoảng cách và biên độ thị sai | **Đúng phần mã.** Mã còn giả định camera cao hơn tâm màn 108 mm, lệch trước 62,8 mm, người xem cách 600 mm, mặt rộng 145 mm | `liva-ui/src/cup/cupOffAxisParallax.ts:209-213`; `liva-ui/src/cup/cupOffAxisParallax.ts:227`; `liva-ui/src/cup/cupOffAxisParallax.ts:245-246` |
| C16 | Cổng tải Gate 2 ở 30 FPS: ít nhất 24,5 FPS và p95 thời gian khung tối đa 42 ms | **Đúng** | `scripts/lib/pi-bench-matrix-core.mjs:28-29` |
| C17 | Lõi PC giữ hàng đợi `MIC_IN` 64 khung và bỏ khung mới khi đầy; `VadStart` và `VadEnd` đều thành `Listening` | **Đúng.** Liên quan cách xả âm pre-roll ở `R14-4`: xả dồn một lần có thể làm đầy hàng đợi | `liva-native-core/src/cup/audio.rs:1000-1006`; `liva-native-core/src/cup/audio.rs:165` |
| C18 | Bốn nguồn ngoài có số liệu | **Lead mở lại:** (1) YuNet trên Pi 5 (Swallow Incubate, OpenCV 4.10.0): 640×480 mất 67,74 ms khi ghim 1 nhân, 50,79 ms trên 4 nhân. **Khớp.** (2) UltraFace RFB-320 INT8 trên Pi 5 Trixie (thẻ model của Arm, ORT 1.26.0, 320×240): p50 6,66 ms. **Khớp**; p90 trên trang là 6,703 ms. (3) Bản rẽ nhánh Wyoming low-latency: đệm 0,5 s trước điểm thức. **Khớp.** Nhưng bản trả lời tả ngược phần tiếng báo: mặc định là bỏ âm mic trong lúc phát tiếng báo (cộng 0,5 s), và cờ dùng để tắt việc bỏ đó. (4) Bài diễn đàn Raspberry Pi ngày 23/03/2026: có bản vá Chromium bật pipewire-libcamera. **Khớp ngày và bản vá**, nhưng bài viết nói "webcam capture", không nói rõ camera CSI | Các trang nguồn mà bản trả lời dẫn |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11`/`R12`/`R13` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ. "Mới" nghĩa là chưa có trên lộ trình, kể cả khi một tài liệu nghiên cứu đã nêu.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Thu âm bằng một dịch vụ trong phiên người dùng qua PipeWire. Bộ dò là tiến trình riêng do bridge sinh. Bridge cấp quyền gửi âm theo từng lượt; trang không mở mic khi dùng cách thu này | `N86` mục (1) để ngỏ chọn tiến trình | **Một phần** → `R14-4` |
| 1 | Giao thức lượt (bắt đầu, xác nhận, kết thúc), gửi kèm âm trước điểm thức thử 600 ms (so với 300 và 900 ms). PC chỉ bỏ cụm gọi ở đầu câu và không tắt cổng từ đánh thức của cả máy | `N86` mục (2) | **Một phần** → `R14-4` |
| 1 | Ba đường gọi tạm, không xếp hạng: model có sẵn, Vosk ngữ pháp, nút bấm để nói thứ hai. Thêm phát hiện model "Hey Lyra" (C1) | Ghi chú `N86`; nút cứng PBS-11B hai chức năng ở [tài liệu 17](./17-kho-khan-tung-phan-lyra.md) | **Một phần** → `R14-5` |
| 1 | Tắt mic phải giữ qua khởi động lại; ghi lỗi hay thiếu tệp thì nghiêng về tắt (C7) | `N41` nói về tầng cắt mic, không nói về lưu trạng thái | **Mới** → `R14-3` / `N90` |
| 1 | Lệnh âm lượng chạy dưới tài khoản hệ thống có thể chỉnh nhầm phiên hoặc nhầm loa HDMI; chuyển sang tiến trình trong phiên người dùng với lệnh có kiểu (C8) | `N44` chỉ ghi đo 3 lệnh trên Pi | **Mới** → `R14-2` / `N89` |
| 1 | Công bố chính sách khi màn ngủ (C3); không chép âm sang sidecar khi đang nối PC (C5) | Không có | **Mới** → `R14-6` |
| 1 | Bằng chứng riêng tư: đếm `MIC_IN` và byte âm ở cả Pi lẫn PC, dùng PCM giả có dấu vị trí, cố tình gửi một khung trước lượt để kiểm phép đếm | `N86` mục (2) có test đếm khung | **Một phần** → `R14-4` |
| 1 | Cách Wyoming, Home Assistant, Rhasspy, OVOS dò từ đánh thức và giữ âm trước điểm thức | — | Tham khảo, không thành việc |
| 2 | Kiosk bỏ cuộc khi bridge chậm (C9); không có gì mở lại Chromium (C10) | [Tài liệu 17](./17-kho-khan-tung-phan-lyra.md) (đính chính A14, phần phần cứng cốc) đề xuất một dịch vụ systemd tự khởi động lại, chưa lên lộ trình; [tài liệu 24](./24-doi-chieu-hoi-dap-astra-dot2-coc.md) §6 để sau `N85` | **Mới** → `R14-1` / `N88` |
| 2 | Dịch vụ `systemd --user` do labwc khởi chạy, giới hạn số lần mở lại và giãn thời gian, màn báo lỗi riêng; bỏ điểm vào XDG cũ | Như trên | **Mới** → `R14-1` |
| 2 | Trang gửi nhịp tim kèm số khung đã vẽ qua WebSocket sẵn có; bridge ghi tệp sức khỏe cho tiến trình giám sát đọc; không thêm cổng, không bật remote debugging | Không có | **Mới** → `R14-1` |
| 2 | Thứ tự tầng khôi phục: WebGL (`N85`) → nạp lại trang 1 lần → mở lại Chromium tối đa 2 lần → bridge 0 lần do kiosk yêu cầu → không tự khởi động lại máy | `R13-4` (mỗi thao tác một tầng) | **Một phần** → `R14-1` |
| 2 | `N84` phải dựng transport mới vì token `readonly` (C11) | `R13-3` | **Một phần** → ghi chú `N84` |
| 2 | Khởi động lại không tự mở mic | `N84` (không), `N90` | Trùng `R14-3` |
| 3 | Thay nguồn mặt: nhiều mặt thật, bỏ độ tin cậy cố định (C13); không nhảy về giữa khi thêm người (C14); hằng số theo camera thật (C15) | `N43` | **Một phần** → `R14-7` |
| 3 | Nếu làm `N43`: Camera Module 3 thường + libcamera + YuNet gốc trên CPU, 320×240, 8 Hz; camera tắt theo nút tắt mic, bật lại riêng; tọa độ và hiện diện không ra PC | `N43` | **Một phần** → `R14-7` |
| 3 | Thêm `VideoCaptureAllowed: false` vào chính sách Chromium (C12) | Không có | **Mới** → `R14-8` |
| 3 | Đưa `N43` vào v1 hay để sau | — | Chủ dự án quyết, không thành việc |

Tóm lại: 1 việc trùng, 8 việc trùng một phần, 7 việc mới, 2 việc không thành việc.

## 4. Đề xuất R14

`R14-1`, `R14-2` và `R14-3` đứng đầu vì cả ba thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), và đều có phần sửa mã làm được ngay, không chờ phần cứng:

- `R14-1`: khởi động chậm là kiosk không bao giờ mở, và Chromium sập là màn đứng. Nó chặn `N83`.
- `R14-2`: một trong ba lệnh của `N44` gần như chắc không chạy trên cốc cài thật.
- `R14-3`: mic có thể tự mở lại sau khi bridge khởi động lại. Nó được lấy lên theo ngoại lệ hạn mức về an ninh.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R14-1 | Kiosk tự hồi: kiosk không bỏ cuộc khi bridge chậm; một tiến trình giám sát trong phiên người dùng mở lại Chromium có giới hạn rồi dừng ở màn báo lỗi; trang gửi nhịp tim kèm số khung đã vẽ để phát hiện treo; mỗi thao tác khôi phục chỉ một tầng làm; khôi phục không tự mở mic | Sửa script và test: không. Unit `systemd --user`: cần ảnh Trixie có phiên đồ hoạ. Thử lỗi: cần Pi | Lấy lên lộ trình: **`N88`** |
| R14-2 | Lệnh âm lượng ngoại tuyến và phần dò thiết bị của bridge tới đúng phiên PipeWire của kiosk. Xác nhận trên Pi trước, rồi chuyển sang tiến trình trong phiên người dùng nhận lệnh có kiểu, không nới `ProtectHome` cho cả bridge | Xác nhận: cần Pi hoặc ảnh Trixie có phiên đồ hoạ. Sửa mã: không | Lấy lên lộ trình: **`N89`** |
| R14-3 | Tắt mic không tự mở lại sau khi bridge khởi động lại: ghi tệp lỗi thì lần khởi động sau vẫn tắt | Sửa mã và test: không. Thử nút thật: cần Pi | Lấy lên lộ trình: **`N90`** (ngoại lệ an ninh) |
| R14-4 | Cách làm cho `N86` theo bản trả lời: thu âm gốc trong phiên người dùng; bộ dò là tiến trình riêng do bridge sinh (dùng lại cách quản tiến trình con của `K109`, nhưng không dừng khi PC kết nối như sidecar ASR); bridge cấp quyền gửi theo lượt; giao thức lượt có âm trước điểm thức, xả có điều nhịp (C17); PC bỏ cụm gọi ở đầu câu; lời giải thích riêng tư cho hướng dẫn người dùng; đếm khung ở cả hai phía | Không cho phần mã và test với PCM giả | Đề xuất cách làm cho `N86`; vẫn chờ chọn khi làm |
| R14-5 | Đường thử tạm khi chưa có model "Lyra ơi": model "Hey Lyra" đã có (C1), Vosk ngữ pháp, hoặc nút cứng bấm để nói (nút PBS-11B hai chức năng của [tài liệu 17](./17-kho-khan-tung-phan-lyra.md), hay một nút GPIO thứ hai). Không xếp hạng | Đo độ chính xác: cần Pi và mic | Chủ dự án chọn nếu cần gọi được Lyra trước khi xong `N86`/`N40` |
| R14-6 | Chính sách mic khi màn ngủ (C3) và khi đang nối PC (C5): ghi rõ trong mã và hướng dẫn người dùng, có test cho từng ca | Không | Chờ; làm cùng `N86` hoặc `N44` |
| R14-7 | Bổ sung cho `N43`: đầu vào nhiều mặt thật thay độ tin cậy cố định (C13); không nhảy về giữa trong một khung khi thêm người hay mất mặt (C14); hằng số camera theo đúng camera mua (C15); camera tắt theo nút tắt mic, bật lại bằng thao tác riêng; tọa độ và sự kiện hiện diện không ra PC ở chế độ riêng tư. Phương án nếu làm: Module 3 thường + YuNet gốc trên CPU, 320×240, 8 Hz (ước) | Phần mã với tọa độ giả: không. Camera và đo: cần Pi | Chờ chủ dự án quyết `N43` ở v1 hay sau |
| R14-8 | Thêm `VideoCaptureAllowed: false` vào chính sách Chromium, giữ danh sách loopback; kiểm chính sách thực có hiệu lực trên kiosk | Sửa tệp: không. Kiểm hiệu lực: cần Pi | Chờ; nhỏ, làm cùng `R14-7` hoặc bất kỳ PR nào chạm `deploy/cup/` |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có mấy phần chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người làm đọc thẳng bản trả lời:

- **Câu 1, bảng nơi đo riêng tư:** log cần có ở Pi, trước lớp TLS và ở PC; các ca thử âm (TV, quạt, loa Lyra, rút USB, tắt mic giữa lúc xác nhận lượt).
- **Câu 2, mẫu unit và lệnh kiểm:** lệnh chỉ đọc để kiểm `graphical-session.target` trên ảnh Pi; mẫu hai unit `liva-cup-kiosk.service` và `liva-cup-fault.service`; đoạn autostart labwc. Tất cả chưa chạy, phải kiểm bằng `systemd-analyze --user verify` và trên đúng phiên kiosk.
- **Câu 2, bảng thử lỗi có kiểm soát:** giết riêng tiến trình renderer hay GPU sau khi kiểm đúng PID, dùng `SIGSTOP` để thử treo, tắt/bật đầu ra màn, mốc thời gian t0–t5 trên cùng một đồng hồ.
- **Câu 3, thử camera:** các bước `rpicam-hello` → `wpctl status` → `getUserMedia` trong Chromium; so không vỏ, acrylic, acrylic kèm phim và cửa sổ riêng ở nhiều điều kiện sáng.

## 6. Không lấy từ bản trả lời

- **Các con số đề xuất** gắn nhãn (ước): âm trước điểm thức 600 ms trong vòng đệm 1.200 ms; 4 s chờ nói và 15 s tối đa mỗi lệnh; nhịp tim 2 s, nghi treo sau 3 nhịp thiếu; `StartLimitBurst=3` trong 600 s; 8 Hz ở 320×240. Chúng là điểm bắt đầu khi làm, chưa thành điều kiện nghiệm thu cho tới lần đo đầu.
- **Hợp đồng chi tiết của Câu 1:** đường socket `/run/liva-cup-io/capture.sock`, nhóm setgid, tên dịch vụ `liva-cup-capture`/`liva-cup-wake`, thông điệp `cup_local_wake_v1`. Người làm `N86` tự chốt cấu trúc.
- **Khoá thận trọng sau mọi lần bridge khởi động lại khi không có chốt vật lý đáng tin:** người dùng sẽ phải bấm nút đế sau mỗi lần bridge sập. Đây là đánh đổi trải nghiệm. `N90` chỉ đòi điều chắc chắn (đã tắt thì không tự mở); cách xử lý lần chạy đầu khi chưa có tệp để chủ dự án quyết khi làm.
- **Phép tính 8 × 67,74 ms ≈ 542 ms mỗi giây** với YuNet 640×480: bản trả lời cũng nói đây chỉ là dấu hiệu nên thử ảnh nhỏ hơn, không phải mức CPU đo được.
- **Đưa `N43` vào v1 hay để sau:** bản trả lời chỉ nêu đánh đổi, không chọn; chủ dự án quyết.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N88`, `N89`, `N90`, ghi chú thêm ở `N43`, `N44`, `N84`, `N86` và Mốc 4
- [24-doi-chieu-hoi-dap-astra-dot2-coc.md](./24-doi-chieu-hoi-dap-astra-dot2-coc.md) — đợt 2; đề xuất `R13`, trong đó `R13-1` (`N86`) được bổ sung ở `R14-4`
- [23-doi-chieu-hoi-dap-astra-coc-3d.md](./23-doi-chieu-hoi-dap-astra-coc-3d.md) — đợt 1; đề xuất `R12`
- [17-kho-khan-tung-phan-lyra.md](./17-kho-khan-tung-phan-lyra.md) — đã nêu trước Cốc chưa có cách bắt đầu nói, nút cứng bấm để nói và kiosk tự hồi
- [10-body-link-spec.md](./10-body-link-spec.md) — giao thức giữa cốc và LIVA
