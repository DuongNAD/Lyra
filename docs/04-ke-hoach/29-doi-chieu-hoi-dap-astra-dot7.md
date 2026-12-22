---
title: "Đối chiếu hỏi đáp GPT Astra đợt 7 (20/12/2026): một nơi ghi đèn WLED, quyền Owner theo phiên, đồng ý thu ngoại tuyến, test đổi biến môi trường, shell test vào CI; đề xuất R18"
updated: 2026-12-20
commit: d9f72d63
status: living
---

# Đối chiếu hỏi đáp GPT Astra đợt 7 (20/12/2026)

Sau [tài liệu 28](./28-doi-chieu-hoi-dap-astra-dot6.md), lead viết năm câu hỏi cho phiên GPT 6.3 Astra (ChatGPT), đặt tên theo đề xuất:

1. `R18-1`: quyền Owner của Cốc khi phiên kết thúc (`#494`). Cùng thiết bị nối lại có giữ Owner không? Ghi `PAIR_RESULT` lỗi thì xoá hay giữ bản ghi?
2. `R18-2`: mic ngoại tuyến khi trang nạp lại (`K280`), và `start()` của mic bị gọi chồng.
3. `R18-3`: test Rust đổi biến môi trường khi chạy song song, và test đo thời gian chập chờn trên CI.
4. `R18-4`: một nơi duy nhất ghi đèn LED của Cốc (mute, trạng thái não, cảnh báo, mất kết nối).
5. `R18-5`: đưa `deploy/cup/test-*.sh` vào CI với ít phút nhất.

Chủ dự án tự gửi câu hỏi. Bản trả lời dài 307 dòng. Nó đọc mã ở `a2943ec7` và đối chiếu thêm `origin/main` cục bộ ở `8db259e6`. Nó chỉ nghiên cứu: không sửa repo, không chạy test, không đo trên thiết bị. Sandbox của nó không ghi được lên Drive, nên lead lấy bản trả lời từ thư mục tạm trên máy Mac.

Tài liệu này làm ba việc:

- kiểm 14 khẳng định chính của bản trả lời về mã;
- lọc đề xuất với lộ trình và với [tài liệu 22](./22-doi-chieu-danh-gia-ngoai-coc-3d.md) tới [tài liệu 28](./28-doi-chieu-hoi-dap-astra-dot6.md);
- giữ phần mới thành `R18-1…R18-7`.

Theo quy ước ở [lộ trình §1](./01-lo-trinh.md#1-cách-dùng), hai đề xuất đầu bảng được lấy lên lộ trình: `R18-4` thành `N98`, `R18-1` thành `N99`. Hàng `N44` được thêm ghi chú về `R18-2`. Không hàng nào được đóng hay mở lại.

## 1. Nguồn và phạm vi

- **Câu hỏi và bản trả lời:** không nằm trong repo. Bản sao ngoài git ở thư mục nghiên cứu của LIVA-assets trên máy Mac của chủ dự án:
  - câu hỏi (bản tóm tắt năm câu): `HOI_GPT_ASTRA_DOT7_2026-12-20`;
  - bản trả lời: `HOI_DAP_ASTRA_DOT7_2026-12-20`.
- **Cách bản trả lời ghi bằng chứng:** mỗi khẳng định gắn nhãn (mã), (nguồn) hoặc (ước). Mọi thời lượng, cỡ mẫu, ngưỡng và tên test đề xuất gắn nhãn (ước) đều **chưa đo, chưa có**.
- **Đối chiếu với:** mã trên `main` @ `d9f72d63`. Từ `8db259e6` tới đó, `main` gộp thêm `#491`, `#498`, `#485`, `#487`, `#495` và `#494`. `#494` là PR mà câu 1 hỏi về. Các PR `#496` (đèn sau khi bật mic, liên quan câu 4), `#486`, `#471`, `#479`, `#501`, `#502`, `#503` còn mở lúc đối chiếu, nên không tính vào.
- **Cách kiểm:** một agent Sonnet của lead đọc mã cho cả 14 khẳng định, chỉ đọc. Lead tự đọc lại C6 (chính sách thu mic), C9 (camera của MCP), C10 (đồng bộ đèn trong `upstream.rs`). Lead cũng tự đếm chỗ gọi `post_state` và tìm nơi bật cờ thu ngoại tuyến.
- **Chưa kiểm:** câu của bản trả lời về một ca trong test `#499` có cờ bật và mic bị khoá cứng. Các nguồn ngoài (W3C Media Capture, hợp đồng an toàn của `std::env::set_var`, nextest, `serial_test`, Google Home, Apple Watch) chưa được mở lại.

## 2. Kiểm chứng

| # | Bản trả lời nói | Kết quả | Bằng chứng |
|---|---|---|---|
| C1 | Cùng thiết bị nối lại hợp lệ thì thay phiên đang sống mà không hoàn Owner; guard của phiên cũ chạy sau thì bỏ qua | **Đúng.** Đường `Installed(prev)` cố ý không hoàn Owner, và test của `#494` khẳng định Owner được giữ khi thay phiên. Guard của phiên cũ chỉ dọn khi phiên đang cài vẫn là chính nó. **Hệ quả:** sau cùng một lần mạng chập, Owner bị hạ nếu bridge kịp thấy kết nối cũ chết trước khi nối lại, và được giữ nếu không kịp. Kết quả phụ thuộc thứ tự hai tác vụ | `liva-native-core/src/cup/server.rs:804-808`; `liva-native-core/src/cup/server.rs:842-861`; `liva-native-core/src/cup/server.rs:2496-2513`; `liva-native-core/src/cup/server.rs:4487-4520` |
| C2 | Bộ đếm mã phiên bắt đầu lại từ 1 mỗi lần khởi động máy chủ | **Đúng.** Số dòng trong bản trả lời lệch (đọc ở mốc cũ). Mã phiên chỉ duy nhất trong một lần chạy | `liva-native-core/src/cup/server.rs:1683`; `liva-native-core/src/cup/server.rs:2474` |
| C3 | Ghi `PAIR_RESULT` lỗi sau khi đã lưu thì vẫn giữ bản mới, vẫn phát snapshot và trả lỗi | **Đúng.** Test chỉ kiểm bản ghi còn trong RAM và snapshot; không đọc lại kho trên đĩa | `liva-native-core/src/cup/server.rs:2410-2427`; `liva-native-core/src/cup/server.rs:4610-4649` |
| C4 | Owner đến từ biến môi trường, ghi đè lúc chạy hoặc cấu hình; hàm hoàn chỉ xét chế độ và cờ | **Đúng.** Owner không có TTL đặt cờ hoàn khi ngắt; có TTL thì không. Hàm hoàn không nhận phiên hay thiết bị, nên mọi đường thoát phiên đúng một lần chỉ nhờ quy ước gọi | `liva-native-core/src/commands/config.rs:795-807`; `liva-native-core/src/commands/config.rs:879-882` |
| C5 | Có khoá dùng chung cho test `LIVA_TOOL_CALLING`, giữ qua `.await`; `#494` thêm khoá riêng cho trạng thái chạy của bộ nhớ Cốc | **Đúng.** Khoá của `#494` bảo vệ một biến toàn cục lúc chạy, không phải biến môi trường | `liva-native-core/src/lib_tests.rs:4-7`; `liva-native-core/src/lib_tests.rs:979-982`; `liva-native-core/src/commands/config.rs:884-890` |
| C6 | Khi PC chưa nối, nhánh ngoại tuyến chỉ cần cờ, `active` và `sidecar_running`; cả lúc rảnh lẫn lúc ngủ đều qua | **Đúng.** Nhánh này không xét `isSleeping`, không đòi `talking`, và không cần thao tác người dùng sau khi nạp lại trang. **Giảm nhẹ:** cờ mặc định tắt và không bật ở đâu trong `deploy/`, trang HTML hay `public/`, nên hiện chưa chạy | `liva-ui/src/cup/cupOfflineMicPolicy.ts:63-114` |
| C7 | `start()` gọi lần hai khi lần đầu còn chờ thì trả `true` dù mic chưa mở | **Đúng.** `active` được gán trước các `await`. Khi thiếu nhãn thiết bị, một stream dò được mở trước stream XVF3800. **Giảm nhẹ:** nơi gọi duy nhất bỏ qua giá trị trả về | `liva-ui/src/cup/cupMicCapture.ts:421-435`; `liva-ui/src/cup/cupMicCapture.ts:448-476`; `liva-ui/src/cup/CupApp.vue:753-762` |
| C8 | Có 177 dòng `std::env::set_var` / `remove_var` trong 37 tệp Rust, 4 dòng trong 3 chương trình `src/bin` | **Đúng.** Mẫu rộng hơn (không có tiền tố `std::env::`) cũng ra 177 dòng, nên không có bí danh | `git grep -c` tại `d9f72d63` |
| C9 | MCP ghi WLED trực tiếp: bật cảnh báo trước khi chụp, tắt khi dọn; không xét mute | **Đúng một phần.** Mã đúng như mô tả, và `cup_set_led` cũng không xét mute. Nhưng camera bị tắt cứng ở v1, nên đường chụp hiện không chạy. Đường `cup_set_led` thì chạy | `crates/liva-cup-bridge/src/mcp.rs:591-609`; `crates/liva-cup-bridge/src/mcp.rs:763-773`; `crates/liva-cup-bridge/src/mcp.rs:877-882`; `crates/liva-cup-bridge/src/main.rs:195` |
| C10 | `upstream.rs` gửi màu theo STATE và ERROR trong `JoinSet`, cập nhật bộ nhớ màu đã đồng bộ trước khi POST xong | **Đúng.** POST lỗi chỉ ghi `debug!`. Cùng màu đó sẽ không được gửi lại cho tới khi trạng thái đổi | `crates/liva-cup-bridge/src/upstream.rs:1095-1112`; `crates/liva-cup-bridge/src/upstream.rs:1132-1152` |
| C11 | CI có 11 job cộng một job tổng `ci-required`, không phải "DAG 4 job" | **Đúng.** Câu "4-job DAG" nằm trong `CLAUDE.md` và đã cũ | `.github/workflows/test.yml:394-398` |
| C12 | Không workflow nào gọi `deploy/cup/test-*.sh` | **Đúng.** Có 8 tệp test shell trong `deploy/cup/` | `deploy/cup/test-soak-cpu.sh`; `deploy/cup/test-in-container.sh` |
| C13 | `test-ka86-kiosk.sh` dùng `[2-9][0-9]*` nên bỏ sót 10–19 giây | **Đúng một phần.** Mẫu đúng là không khớp 10–19 giây, nhưng test đặt thời gian chờ ngắn nên thời gian thật chỉ vài giây. Điểm mù chỉ lộ khi runner rất chậm | `deploy/cup/test-ka86-kiosk.sh:69-71` |
| C14 | `test-sec-a2.sh` có nhánh Perl chỉ chạy khi máy có Perl | **Đúng.** Thiếu Perl thì nhánh bị bỏ qua mà không in `SKIP` | `deploy/cup/test-sec-a2.sh:652-699` |

Lead đếm thêm chỗ gọi `WledClient::post_state` trong bridge: có sáu chỗ. Bốn chỗ đang chạy: hai ở `mute.rs`, một ở `upstream.rs`, một ở `cup_set_led`. Hai chỗ thuộc camera đang tắt.

## 3. Lọc trùng

| Câu | Đề xuất | Đã có | Kết luận |
|---|---|---|---|
| 4 | Một tác vụ duy nhất ghi WLED. Nó giữ trạng thái mới nhất, chỉ ghi nhận sau khi POST thành công, tự gửi lại khi lỗi, và để mute đứng trên mọi nguồn (C9, C10) | `N41` lo công tắc phần cứng và LED; `N90` lo mic không tự mở lại; `#496` (đang mở) lo màu sau khi bật mic | **Mới** → `R18-4` / `N98` |
| 4 | Đo trễ từ nút tới chặn PCM và tới màu thật; đo hồi phục khi WLED mất Wi-Fi hoặc khởi động lại | `N41` cần Pi | **Để dành** (§5), thành mục (6) của `N98` |
| 1 | Quyền Owner gắn với đúng một phiên; kết quả không phụ thuộc thứ tự hai tác vụ (C1, C2, C4) | `#494` đã gộp, cố ý giữ Owner khi cùng thiết bị nối lại | **Mới** → `R18-1` / `N99` |
| 1 | Ghi `PAIR_RESULT` lỗi: giữ bản mới, test đọc lại kho trên đĩa (C3) | `#494` giữ bản ghi, chỉ test trong RAM; `N92` lo ghi tệp bền | **Một phần** → gộp vào `N99` |
| 2 | Mỗi trang mới cần thao tác đồng ý thu ngoại tuyến, báo đang thu liên tục, không thu khi Cốc ngủ (C6) | `N44`, `K280`; cờ mặc định tắt | **Mới, chưa chạy ở bản hiện tại** → `R18-2`, ghi chú `N44` làm điều kiện trước khi bật cờ |
| 2 | Máy trạng thái `start`/`stop`/`dispose`/`devicechange` của mic (C7) | `#492` (thẻ LA12, LA13) chặn dọn nhầm tài nguyên của lần gọi sau | **Một phần** → `R18-6` |
| 3 | Test Rust không ghi biến môi trường của tiến trình cha; tiêm cấu hình, kiểm phần đọc môi trường bằng tiến trình con (C5, C8) | `#491` sửa một ca chập chờn bằng khoá dùng chung | **Mới** → `R18-3` |
| 3 | Tách tính đúng khỏi ngân sách độ trễ; chỉ xét p99 khi đủ mẫu | `#498` đã đổi một test sang p99 | **Một phần** → `R18-7` |
| 5 | Bước shell nhẹ trong job `npm-lint-and-scripts`; ShellCheck chỉ cảnh báo lúc đầu; Docker ARM64 chạy tay (C11–C14) | Không có | **Chủ dự án quyết** → `R18-5`, §6 |
| 5 | `CLAUDE.md` mô tả CI là "DAG 4 job" (C11) | — | **Chủ dự án quyết** (§6): `CLAUDE.md` đang có thay đổi chưa commit trên máy chủ dự án |

Tóm lại: 2 việc mới thành hàng lộ trình, 5 đề xuất chờ hoặc chờ chủ dự án, 2 phần để dành cho lúc đo, 1 ghi chú vào hàng đang mở.

## 4. Đề xuất R18

`R18-4` và `R18-1` đứng đầu. Cả hai sửa mã đang chạy, không cần Pi cho phần mã, và cả hai đụng tới quyền riêng tư của người đứng trước Cốc.

- `R18-4`: đèn là tín hiệu riêng tư của Cốc. Hiện bốn nơi cùng ghi đèn, và một POST hỏng không được gửi lại (C9, C10). Đèn có thể báo sai lúc mute hoặc sau khi WLED chập mạng. Bản trả lời cũng xếp câu này đầu bảng.
- `R18-1`: sau cùng một lần mạng chập, Owner khi bị hạ, khi được giữ, tuỳ thứ tự hai tác vụ (C1). Chọn giữ hay hạ là việc của chủ dự án; làm cho kết quả không phụ thuộc thứ tự thì làm được ngay.

`R18-2` cũng về quyền riêng tư nhưng chưa thành hàng: cờ thu ngoại tuyến đang tắt và chưa bật ở đâu (C6). Nó thành điều kiện trước khi bật cờ, ghi ở `N44`.

| ID | Đề xuất | Cần phần cứng? | Trạng thái |
|---|---|---|---|
| R18-1 | Quyền Owner gắn với đúng một phiên (đời máy chủ cùng mã phiên); dọn phiên A không hạ được quyền của phiên B; kết quả như nhau ở cả hai thứ tự; ghi `PAIR_RESULT` lỗi thì giữ bản mới và test đọc lại kho trên đĩa | Không | `N99` |
| R18-2 | Đồng ý thu ngoại tuyến theo từng trang: thao tác bật chỉ sống trong RAM của trang; báo đang thu liên tục; không thu khi Cốc ngủ hay đang mute; PC trở lại thì không tự chuyển âm thanh ngoại tuyến sang PC | Không; phần đo cần Pi và XVF3800 | Chờ; điều kiện trước khi bật cờ, ghi chú `N44` |
| R18-3 | Test Rust không ghi biến môi trường của tiến trình cha: tiêm cấu hình cho logic, kiểm phần đọc môi trường bằng tiến trình con; làm nhóm khoá, quyền công cụ, dữ liệu trước; thêm kiểm chênh lệch số chỗ ghi theo tệp | Không | Chờ kết quả săn test chập chờn `LC02` của case |
| R18-4 | Một tác vụ duy nhất ghi WLED cho cả bridge; một hàm thuần chọn màu theo thứ tự ưu tiên; chỉ ghi nhận sau khi POST thành công; tự gửi lại khi lỗi; tối đa một POST đang chờ; `cup_set_led` và (khi bật) camera đi qua cùng tác vụ | Không; phần đo cần Pi và ESP32 | `N98` |
| R18-5 | Shell test vào CI: bước `bash -n` và nhóm test nhẹ trong job Ubuntu sẵn có; ShellCheck cảnh báo trước; Docker ARM64 chạy tay trước phát hành. Trước đó sửa mẫu giây ở C13 và cho nhánh Perl ở C14 in `SKIP` | Không | Chủ dự án quyết (§6) |
| R18-6 | Máy trạng thái cho mic của trang Cốc: hai `start()` chồng nhau cùng chờ một kết quả; `stop` lúc đang xin quyền trả `false` ngay; `dispose` là trạng thái cuối; `devicechange` không chuyển sang mic mặc định | Không | Chờ; nơi gọi hiện bỏ qua giá trị trả về |
| R18-7 | Tách tính đúng khỏi ngân sách độ trễ trong test: ghi n, p50, p95, p99, max; dưới 1.000 mẫu thì ghi "thiếu mẫu"; thêm watchdog tiến triển cho từng reader | Không | Chờ |

## 5. Những gì để dành cho lúc phần cứng về

Bản trả lời có hai phần chỉ dùng được khi có đồ thật. Tài liệu này không chép lại; người đo đọc thẳng bản trả lời:

- **Câu 4, mục 6:** trên Pi và ESP32, đo p50/p95/p99 từ cạnh nút tới chặn PCM và tới màu thật; thời gian hồi phục sau khi WLED mất Wi-Fi; số POST mỗi lần đổi; số lần sai màu sau timeout và sau khi WLED khởi động lại. Đã thành mục (6) của `N98`.
- **Câu 2, mục 6:** trên Pi và XVF3800, ghi mốc báo trước, track sống, khung PCM đầu, bấm mute, khung PCM cuối, track kết thúc; đếm số lần mic tự mở khi khởi động nguội, nạp lại trang lúc PC tắt, rút cắm USB và khi WLED mất mạng. Dùng khi làm `R18-2`.

## 6. Lựa chọn cho chủ dự án

Bản trả lời chỉ khuyên, không quyết. Lead chép lại phương án **theo bản trả lời**, để chủ dự án đọc khi cần quyết. Không phương án nào ở đây là quyết định:

| Việc | Phương án theo bản trả lời |
|---|---|
| Owner khi cùng thiết bị nối lại liền mạch (`N99` mục 0) | Hạ về Guest, vì người đứng trước Cốc có thể đã đổi dù thiết bị giữ nguyên. Nếu cần nối tiếp sau mất mạng thì thiết kế quyền nối tiếp riêng, có hạn, bắt xác thực lại |
| Owner có TTL khi đổi cốc | Chưa khuyên; cần chủ dự án xác nhận TTL có đi theo thiết bị không |
| Lỗi nặng của não khi mất kết nối (`N98`) | Giữ đèn cảnh báo qua lần ngắt cho tới khi kết nối mới được xác thực hoặc người dùng xác nhận |
| Shell test vào CI (`R18-5`) | Thêm bước nhẹ vào job `npm-lint-and-scripts`, không thêm job bắt buộc. ShellCheck chỉ cảnh báo cho tới khi có đường cơ sở. Docker ARM64 thành workflow chạy tay trước phát hành |
| Câu "DAG 4 job" trong `CLAUDE.md` | Sửa thành 11 job cộng `ci-required`. Lead không sửa vì `CLAUDE.md` đang có thay đổi chưa commit trên máy chủ dự án |

## 7. Không lấy từ bản trả lời

- **Các con số đề xuất** gắn nhãn (ước): bậc chờ 250 ms tới 5 s, dao động ±20%, 1.000 mẫu, 0,2–0,8 phút runner, 20–90 phút cho Docker. Chúng là điểm bắt đầu, chưa thành điều kiện nghiệm thu.
- **Tên test đề xuất:** bản trả lời tự gắn (ước). Hàng lộ trình ghi hành vi cần kiểm, không ghi tên test.
- **Phần camera của câu 4 như việc làm ngay:** camera tắt cứng ở v1 (C9). Chỉ giữ thành điều kiện "khi bật camera" ở `N98`.
- **Kiểm kê 177 dòng theo mức A/B/C/X:** chỉ là danh sách khởi đầu cho `R18-3`. Bản trả lời tự nói số dòng không phải số test, và không chứng minh các tệp chạy chung một tiến trình.

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md): hàng `N98`, `N99`; ghi chú thêm ở `N44`; Mốc 4
- [28-doi-chieu-hoi-dap-astra-dot6.md](./28-doi-chieu-hoi-dap-astra-dot6.md): đợt 6; đề xuất `R17`
- [26-doi-chieu-hoi-dap-astra-dot4-coc.md](./26-doi-chieu-hoi-dap-astra-dot4-coc.md): đợt 4; ranh giới bridge và phiên desktop
- [25-doi-chieu-hoi-dap-astra-dot3-coc.md](./25-doi-chieu-hoi-dap-astra-dot3-coc.md): đợt 3; `N90` (mic không tự mở lại)
- [10-liva-cup-bridge.md](../02-thanh-phan/10-liva-cup-bridge.md): tài liệu as-built của bridge
