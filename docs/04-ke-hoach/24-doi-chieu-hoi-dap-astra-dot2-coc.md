---
title: "Đối chiếu hỏi đáp GPT Astra đợt 2 về Cốc Lyra (19/12/2026): kiểm chứng, lọc trùng, đề xuất R13"
updated: 2026-12-19
commit: 0903071c
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 2 về Cốc Lyra (19/12/2026)

Sau [tài liệu 23](./23-doi-chieu-hoi-dap-astra-coc-3d.md), lead viết thêm 5 câu hỏi cho phiên GPT 6.3 Astra (ChatGPT) về những việc của Mốc 4 có thể chuẩn bị trước khi phần cứng về. Năm câu gồm:

1. từ đánh thức "Lyra ơi" trên Pi (`N40`);
2. ngày đầu với mic XVF3800 và loa (`N41`, `N42`);
3. lấy lại token sau khi bridge khởi động lại, và GPU Chromium chạy dài (`N84`, `N85`);
4. cười mà vẫn khép môi ở /m b p/ (`R12-4`);
5. nhiệt và tiếng quạt trong ống acrylic.

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 772 dòng, đọc mã trên `origin/main` @ `0903071c`, và chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị.

Tài liệu này làm ba việc:

- kiểm các khẳng định chính của bản trả lời về mã và tài sản;
- lọc đề xuất với lộ trình và với [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md), [tài liệu 23](./23-doi-chieu-hoi-dap-astra-coc-3d.md);
- giữ phần mới thành `R13-1…R13-10`.

Theo quy ước ở [mục lục tài liệu](../README.md#2-đọc-theo-vai-trò), chỉ hai đề xuất đầu bảng được lấy lên [lộ trình](./01-lo-trinh.md), thành `N86` và `N87`. Ngoài ra, dòng `N40` của lộ trình được sửa vì ghi sai (B1).

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi: `HOI_GPT_ASTRA_DOT2_2026-12-19`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT2_2026-12-19`.
- **Một lỗi của chính bộ câu hỏi:** câu 1 chép lại dòng `N40` cũ, rằng bộ dò từ đánh thức streaming đã nằm trong `liva-cup-bridge` (PR `#235`). Lead không kiểm lại trước khi gửi. Bản trả lời đọc mã và chỉ ra điều đó không đúng (B1).
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn một nhãn (mã), (nguồn) hoặc (ước).
  - Mọi ngưỡng, quy mô dữ liệu, thời lượng và công suất gắn nhãn (ước) đều **chưa đo**.
  - Các tệp cấu hình mẫu (WirePlumber, PipeWire, unit systemd, `config.txt`) và lệnh DFU chưa chạy trên máy nào.
- **Đối chiếu với:**
  - mã trên `main` @ `0903071c`;
  - hai tệp `bellatrix-0.2.5-pi.vrm` và `bellatrix-0.2.5-can-mat.vrm` trên máy Mac;
  - gói `three` 0.184.0 đã cài trong `node_modules` ở thư mục gốc;
  - báo cáo hub `test_runs/liva-mac_K75_report.md`.
- **Nguồn ngoài** gồm openWakeWord, LiveKit WakeWord, thẻ model VieNeu-TTS và Piper, OpenSLR, tài liệu Seeed và XMOS về XVF3800, WirePlumber, PipeWire, mã Chromium (`gpu_process_host.cc`, Blink WebGL), tài liệu Raspberry Pi về quạt, và thông số quạt Noctua, NMB. Lead chưa mở lại từng nguồn. Chỉ các khẳng định về mã và tài sản ở §2 đã được kiểm.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| B1 | PR `#235` chỉ sửa `wake_model.rs`. `liva-cup-bridge` không khai báo bộ chạy ONNX. Chưa xác nhận được bộ dò từ đánh thức chạy trong tiến trình bridge | **Đúng.** PR `#235` (`8ae4eef4`) chỉ đổi một tệp. Phụ thuộc của bridge không có `ort` hay ONNX, và bridge không có mã dò từ đánh thức. Lệnh `pairing_wake_detected` chỉ được khai báo kiểu trong `CupTransport.ts`; không có chỗ nào gửi. **Hệ quả:** Pi chưa tự nghe được "Lyra ơi". Lõi PC có cổng từ đánh thức cho âm từ Cốc, nhưng (lead tự kiểm thêm) trang Cốc chỉ gửi `MIC_IN` lên PC khi đang ở chế độ nói, mà chế độ nói chỉ bật bằng nút trên màn hoặc phím `Space`. Màn DFR1262 không cảm ứng và nút GPIO17 chỉ tắt mic, nên **Cốc lắp kín hiện chưa có cách nào gọi Lyra**; mục 3.2 của [hướng dẫn người dùng Cốc](../03-phat-trien-van-hanh/06-huong-dan-nguoi-dung-coc-lyra.md) ghi gọi Lyra bằng wake word là chưa đúng với mã. Dòng `N40` của lộ trình ghi "PR `#235` đưa đường dò từ đánh thức streaming vào `liva-cup-bridge`" là sai. Số đo `K75` (12,06 % một nhân, p50 20,62 ms mỗi bước 200 ms) là tải CPU của gói đo `cup-wake-bench` chạy riêng trên 300 s âm tổng hợp, không phải của bridge đang chạy và không phải độ chính xác | `git show --stat 8ae4eef4`; `crates/liva-cup-bridge/Cargo.toml`; `liva-ui/src/cup/CupTransport.ts:49`, `liva-ui/src/cup/CupTransport.ts:183`; `liva-native-core/tests/cup_audio_route.rs:1171`; `liva-ui/src/cup/cupOfflineMicPolicy.ts:98-103`; `liva-ui/src/cup/cupTalkButton.ts:75`; `deploy/cup/RUNBOOK.md:83`; `test_runs/liva-mac_K75_report.md` |
| B2 | Trong manifest, model `wakeword_melspec.onnx` ghi Apache-2.0, còn `wakeword_embedding.onnx` và hai classifier ghi `unknown`; hai classifier có `url: null` | **Đúng.** Ghi chú trong manifest nói hai model nền trùng byte với openWakeWord v0.5.1, và nhãn Apache-2.0 cho phần embedding chỉ có ở README của openWakeWord. Điều này đã được ghi từ trước, nhưng nó chặn việc đưa bộ dò vào bản cài công khai | `data/models-manifest.json` |
| B3 | Chương trình đo wake mặc định ngưỡng 0,68 và chống lặp 2 s, khác runtime | **Đúng.** Runtime mặc định 0,58. Số của chương trình đo không so thẳng được với runtime nếu báo cáo không ghi ngưỡng | `liva-native-core/src/bin/wakeword_benchmark.rs:14-15`, `crates/liva-wake-engine/src/lib.rs#DEFAULT_WAKE_THRESHOLD` |
| B4 | `check-pi-audio.sh` kiểm loa mặc định là XVF3800, nhưng phía thu chỉ tìm XVF3800 trong danh sách thiết bị. Trang Cốc không chọn mic theo `deviceId` | **Đúng.** Script có thể báo đạt trong khi Chromium thu từ một mic mặc định khác | `deploy/cup/check-pi-audio.sh:98-104`; `liva-ui/src/cup/cupMicCapture.ts:290-295`; `liva-ui/src/cup/cupMicAecPolicy.ts#buildCupMicAudioConstraints` |
| B5 | Nút tắt mic hiện là nút nối GPIO17 của Pi, bridge chặn khung bằng phần mềm. Nút và mạch tắt mic của XVF3800 (`X1D09`, `X0D30`) là một nguồn trạng thái khác | **Đúng phần mã.** Phần `X1D09`/`X0D30` dựa trên tài liệu Seeed và báo cáo `K30`, chưa kiểm trên bo | `deploy/cup/mute-button.conf.example`; `crates/liva-cup-bridge/src/mute.rs` |
| B6 | Bridge sinh token 32 byte ngẫu nhiên (64 ký tự hex) mỗi lần khởi động, chèn thẻ meta khi phục vụ `/` và `cup.html`, từ chối token trên URL, kiểm `Host` và `Origin` | **Đúng** | `crates/liva-cup-bridge/src/store.rs#generate_session_token`; `crates/liva-cup-bridge/src/static_files.rs#inject_cup_token_meta`; `crates/liva-cup-bridge/src/local_ws.rs#query_has_token` |
| B7 | three.js 0.184 đăng ký `webglcontextlost`/`webglcontextrestored` trên chính canvas được truyền vào. Đường worker truyền OffscreenCanvas của worker | **Đúng phần mã.** Chuyện Chromium có phát hai sự kiện này cho OffscreenCanvas trong dedicated worker hay không, bản trả lời dựa vào mã và bài kiểm của Chromium. Lead chưa thử | `WebGLRenderer.js` của three 0.184 trong `node_modules`; `liva-ui/src/workers/avatarWorker.ts:1863` |
| B8 | Bảng viseme gộp /m b p/, /f v/ và mọi âm khác vào `Nil`. Hàm nhận âm môi có ngữ cảnh, nhưng mốc gửi đi chỉ mang viseme và thời điểm. UI gặp `nil` thì đưa cả 5 kênh về 0 | **Đúng.** Phía UI không phân biệt được "môi khép" với "miệng nghỉ" | `liva-native-core/src/tts/viseme.rs:59`; `liva-native-core/src/tts/viseme.rs:186`; `liva-ui/src/utils/phonemeLipSync.ts#applyPhonemeVisemeToBands` |
| B9 | Ở đường worker, bước phối biểu cảm cuối bị bỏ qua khi không có clip đang chạy hay vừa dừng | **Đúng** với hàm đó (trả về sớm khi không có mẫu clip). Lead chưa kiểm cảm xúc hội thoại có được áp ở chỗ khác khi không có clip. Khi làm `R12-4`, phần phối "cười khép" phải chạy cả lúc chỉ nói | `liva-ui/src/workers/avatarWorker.ts:1102` |
| B10 | Mã vẫn trỏ tới `bellatrix-0.2.3-mieng-to15.vrm` | **Đúng.** Đã có `N82` để đối chiếu tệp thật sự được nạp. Thêm một lý do phải đối chiếu theo nội dung chứ không theo tên: trang thử Bellatrix trên máy Mac đang chép bản dựng lại bằng Charakuru vào đúng tên tệp đó | `liva-ui/src/utils/avatarDefaultModel.ts:18-20` |
| B11 | Metadata của hai tệp 0.2.5 có `modification: prohibited`, `allowRedistribution: false`, `commercialUsage: personalNonProfit`. Bản trả lời khuyên không sửa hai tệp này | **Đúng phần metadata**, kèm `authors: ["LIVA project"]` và `avatarPermission: onlyAuthor`. **Không lấy lời khuyên:** tác giả ghi trong tệp là chính dự án, nên các cờ này không cản chủ dự án sửa. Chúng sẽ đi theo tệp khi phát hành, nên đáng xem lại ở bước B0 của `LICENSE-ASSETS.md` | Đọc phần `VRMC_vrm.meta` trong JSON của hai tệp trên Mac |
| B12 | Ngưỡng nhiệt của bộ đo Pi là 75 °C đạt, 80 °C dừng. `soak.sh` ghi nhiệt nhưng không tự dừng khi chạm 80 °C | **Đúng.** `soak.sh` không có nhánh nào dừng theo nhiệt độ | `scripts/lib/pi-bench-matrix-core.mjs:23-24`; `deploy/cup/soak.sh` |
| B13 | Phép tính: cận trên Poisson một phía 95 % khi không có báo nhầm là `−ln(0,05)/T`; lưu lượng gió `Q = 1,76 × W / ΔT` | **Lead tính lại, khớp:** 0,3745/giờ với 8 giờ, 0,0499/giờ với 60 giờ; 2,34 CFM ở 13,3 W và ΔT 10 °C; 8,04 CFM ở 22,85 W và ΔT 5 °C. Công suất từng linh kiện lấy từ nguồn ngoài, **chưa đo** | Bản trả lời, Câu 1 và Câu 5 |

## 3. Lọc trùng

"Trùng" nghĩa là đã có thẻ, hàng lộ trình hoặc đề xuất `R11`/`R12` làm đúng việc đó. "Một phần" nghĩa là đã có, nhưng bản trả lời thêm một hướng làm hoặc một cách đo đáng giữ.

| Câu | Đề xuất của bản trả lời | Đã có | Kết luận |
|---|---|---|---|
| 1 | Pi chưa có bộ dò từ đánh thức; cần ghi tên tiến trình, hash ba model, số lần suy luận và số lần kích hoạt (B1) | `N40` ghi sai là đã có | **Mới** → `R13-1` / `N86`; sửa `N40` |
| 1 | Giao thức chấm: phát liên tục theo phiên gốc, FPPH tính trên giờ hợp lệ, FRR theo từng người, cận trên Poisson, quét ngưỡng trên tập riêng; mặc định của chương trình đo phải khớp runtime (B3) | Bước 2 của `N40` chưa có giao thức | **Một phần** → `R13-5` |
| 1 | Lập danh mục quyền theo từng tệp và hash; không đóng gói embedding khi chưa có bằng chứng cho đúng tệp (B2) | Manifest ghi `unknown`; `QD-C17` | **Một phần** → `R13-6` |
| 1 | Công thức dữ liệu sạch: 12.000 mẫu dương tổng hợp, 30 người × 40 lượt, 60 giờ âm nền, RIR mô phỏng của OpenSLR SLR28 | Kế hoạch dữ liệu của `K29` | Không thành việc; các con số là ước (§6) |
| 1 | So openWakeWord với microWakeWord và dò từ khoá sherpa-onnx | Không có | Không lấy lúc này (§6) |
| 2 | Ghim mic thu vào XVF3800 ở cả script lẫn trang Cốc (B4) | Không có | **Mới** → `R13-2` / `N87` |
| 2 | Tắt mic: phân biệt nút GPIO17 với mạch của XVF3800; LED đỏ chỉ bật khi tắt mic đã được xác nhận; cắm lại USB không tự bật mic; chân `X0D30` ghi được từ host nên chưa đủ chống Pi bị chiếm quyền (B5) | `N41` | **Một phần** → `R13-7` |
| 2 | Danh sách kiểm tra 2 giờ cho ngày phần cứng về, tệp cấu hình mẫu WirePlumber và PipeWire, chỉ nạp firmware khi có lý do | `N41` bước 2 (`K77`) | **Một phần** → `R13-8` |
| 2 | Chỉ đánh giá AEC3 trên đường không có AEC phần cứng thật | `N42` | Trùng |
| 3 | Lấy token mới bằng cách đọc lại `/cup.html` cùng nguồn rồi chỉ thay WebSocket. Không giữ token qua các lần khởi động, không thêm điểm cấp token. Kèm sáu bước và ma trận test (B6) | `N84` để ngỏ cách lấy token | **Một phần** → `R13-3` |
| 3 | GPU Chromium: tính 3 lần sập trong cùng chế độ, không có gì bảo đảm sẽ chuyển sang dựng bằng phần mềm; ghi chuỗi renderer trên chính context avatar; ba tầng canh gác; không dùng cờ bỏ giới hạn sập (B7) | `N85` | **Một phần** → `R13-4` |
| 4 | Xác nhận model thật trước khi chấm mặt (B10) | `N82` | Trùng |
| 4 | Thử phối trên bản Charakuru trước khi sửa model; quy trình Blender tách `SmileClosed`/`SmileOpen`; ánh xạ vào app; đo khe môi, độ nhếch khoé và so mù. Thêm hai điểm từ mã: `Nil` bị gộp (B8), worker bỏ bước phối khi không có clip (B9) | `R12-4` | **Một phần** → `R13-9` |
| 5 | Ước công suất và lưu lượng gió, bố trí cửa gió, điều tốc quạt theo nhiệt, phiếu đo sau khi in vỏ; `soak.sh` không tự dừng ở 80 °C (B12) | `N83` | **Một phần** → `R13-10` |

Tóm lại: 2 việc trùng, 8 việc trùng một phần, 2 việc mới, 2 việc không lấy.

## 4. Đề xuất R13

`R13-1` và `R13-2` đứng đầu vì:

- `R13-1` sửa một chỗ lộ trình nói sai rằng việc đã xong. Thiếu nó, Cốc lắp kín không có cách gọi Lyra. Nó chặn bước 2 của `N40` và phần đo trên Pi của `N44`.
- `R13-2` thuộc loại "hỏng khi chạy thật" trong thứ tự ưu tiên của [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), và liên quan quyền riêng tư của mic.
- Cả hai có phần sửa mã và test làm được ngay, không chờ phần cứng.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R13-1 | Nối bộ dò từ đánh thức vào đường Cốc trên Pi: chọn tiến trình chạy bộ dò, báo sự kiện cho bridge, khi thức thì Cốc vào chế độ nói (lúc chờ âm không rời Pi), ghi log đủ để chứng minh bộ dò thật sự chạy. Sửa luôn dòng tài liệu bridge đang ngầm nói `cup.html` gửi tín hiệu wake | Sửa mã và test với PCM ghi sẵn: không. Chạy thật: cần Pi | Lấy lên lộ trình: **`N86`** |
| R13-2 | Script kiểm âm thanh kiểm cả nguồn thu mặc định; trang Cốc chọn mic XVF3800 bằng `deviceId`, không tìm thấy thì không thu, không lùi sang mic khác | Sửa mã và test: không. Kiểm trên máy: cần XVF3800 | Lấy lên lộ trình: **`N87`** |
| R13-3 | Cách lấy token cho `N84`: đọc lại `/cup.html` cùng nguồn (`cache: no-store`, không theo chuyển hướng, giới hạn kích thước, chỉ nhận đúng một thẻ meta 64 ký tự hex), không gắn HTML vào DOM, rồi chỉ thay WebSocket theo thế hệ. Thử nhanh có trần rồi chuyển sang thử thưa; không tự nạp lại trang theo chu kỳ | Không | Đề xuất cách làm cho `N84`; vẫn chờ chọn khi làm |
| R13-4 | Bổ sung cho `N85`: ghi chuỗi renderer (`WEBGL_debug_renderer_info`) trên chính context avatar lúc tạo và sau khôi phục, chỉ ở chế độ chẩn đoán; mỗi thao tác khôi phục chỉ một tầng làm (worker, trang, tiến trình kiosk); không dùng `--disable-gpu-process-crash-limit` hay SwiftShader không an toàn trong kiosk | Không cho phần mã; thử trên Pi trước `N83` | Chờ; làm cùng hoặc sau `N85` |
| R13-5 | Giao thức chấm từ đánh thức và mẫu báo cáo một dòng (build, hash model, ngưỡng, giờ hợp lệ, FPPH kèm cận trên, FRR theo người, độ trễ p50/p95/p99, CPU, RSS). Cho chương trình đo dùng cùng ngưỡng và cách chống lặp với runtime, hoặc in rõ ngưỡng | Không cho phần công cụ | Chờ; chuẩn bị cho bước 2 của `N40` |
| R13-6 | Danh mục quyền theo từng tệp cho đường từ đánh thức công khai: engine, trọng số, tập dữ liệu, giọng tổng hợp, kèm hash và revision. Chưa có bằng chứng cho đúng tệp embedding thì không đóng gói | Không | Chờ; chỉ cần trước khi phát hành công khai |
| R13-7 | Định nghĩa mức chứng minh cho tắt mic: tầng nào cắt (mạch XVF3800, khung USB, bridge, PC), đo bằng âm thử ngoài; LED đỏ chỉ khi đã xác nhận; cắm lại USB giữ trạng thái tắt; nêu rõ chân `X0D30` ghi được từ host nên không chống được Pi bị chiếm quyền | Cần XVF3800 | Chờ; bổ sung điều kiện cho `N41` |
| R13-8 | Phiếu ngày phần cứng về: danh sách kiểm tra 2 giờ, tệp cấu hình mẫu WirePlumber/PipeWire (thay đúng tên nút đọc được trên máy), chỉ nạp firmware khi có lý do và sau khi xác nhận đích DFU | Cần XVF3800 và loa | Chờ; dùng cho `K77` |
| R13-9 | Chi tiết cho `R12-4`: thử trên bản Charakuru trước (`happy_eye` + `brow_happy` + một phần `happy_mouth`, quét từng mức); nếu giảm miệng làm mất cả khoé thì tách `SmileClosed`/`SmileOpen` trong Blender; phối chạy cả khi không có clip (B9); `Nil` hiện gộp nhiều loại âm (B8), chỉ thêm khoảng "môi chạm" vào mốc nếu cần khép chủ động; đo khe môi, phần trăm độ nhếch khoé còn giữ và so mù | Không, nhưng phải sửa model nếu cần tách | Chờ chủ dự án; tài sản 3D để ngoài git; PR chạm mã avatar để Draft |
| R13-10 | Chuẩn bị cho `N83` trong vỏ: phiếu đo nhiệt (vị trí cảm biến, từng bước lắp, điện từng nhánh, RPM), đo tiếng quạt tại mic theo từng bậc PWM; cho `soak.sh` hoặc trình điều phối `N83` dừng tải khi chạm 80 °C | Phần script: không. Phần đo: cần vỏ đã in | Chờ; dùng khi in xong vỏ |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có ba phần dài chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người làm đọc thẳng bản trả lời:

- **Câu 2, danh sách kiểm tra 2 giờ:** từng mốc 10–20 phút, lệnh và tiêu chí đạt/hỏng, từ nhận bo tới rút cắm USB khi đang tắt mic.
- **Câu 2, hai tệp cấu hình mẫu:** một luật WirePlumber chặn tạm dừng thiết bị, một nguồn ảo mono lấy đúng kênh đã xử lý của XVF3800. Phải thay tên nút thật trước khi dùng.
- **Câu 5, phiếu đo sau khi in vỏ:** vị trí cảm biến, thời lượng từng tải, cách đo gió và tiếng quạt tại mic, cách tính SNR.

## 6. Không lấy từ bản trả lời

- **Quy mô dữ liệu và mục tiêu chất lượng** gắn nhãn (ước): 12.000 mẫu tổng hợp, 30 người × 40 lượt, 60 giờ âm nền, 3.000 mẫu âm khó, FPPH ≤ 0,05/giờ, FRR < 5 %, ước 2–4 ngày công cho đường cá nhân và 8–15 ngày cho đường công khai. Chúng chưa thành điều kiện nghiệm thu cho tới lần đo đầu.
- **Đổi khung từ đánh thức** sang microWakeWord hay dò từ khoá sherpa-onnx: bản trả lời cũng khuyên giữ khung hiện tại làm mốc so, vì chưa có phép so cùng điều kiện trên Pi và tiếng Việt.
- **Lời khuyên không sửa hai tệp Bellatrix 0.2.5** vì cờ `modification: prohibited` (B11).
- **Unit kiosk có tiến trình giám sát và giới hạn khởi động** (`StartLimitBurst`, `RestartSec`): chỉ cân nhắc sau `N85`. Đợt 3 lấy lên thành `N88` ([tài liệu 25](./25-doi-chieu-hoi-dap-astra-dot3-coc.md)).
- **Giá trị quạt trong `config.txt`** (`fan_temp3` 70 °C) và lệnh nạp firmware: chỉ thử trên máy thật, sau khi đọc mặc định của firmware đã cài.
- **Thử 25 FPS trên màn 50 Hz** để mỗi hình giữ đều hai lần quét: chờ màn DFR1262 thật.
- **Tên các mô-đun mới** (`cupReconnect.ts`, `avatarContextRecovery.ts`, `avatarSmileProfile.ts`…) chỉ là gợi ý đặt tên. Người làm việc tự chọn cấu trúc.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — hàng `N86`, `N87`, dòng `N40` đã sửa và Mốc 4
- [23-doi-chieu-hoi-dap-astra-coc-3d.md](./23-doi-chieu-hoi-dap-astra-coc-3d.md) — đợt 1; đề xuất `R12`, trong đó `R12-4` được bổ sung ở `R13-9`
- [22-doi-chieu-danh-gia-ngoai-coc-3d.md](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) — đề xuất `R11`
- [10-body-link-spec.md](./10-body-link-spec.md) — giao thức giữa cốc và LIVA
