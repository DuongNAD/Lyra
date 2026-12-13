---
title: "Phụ lục tuân thủ dữ liệu cá nhân (Luật 91/2025/QH15 & Nghị định 356/2025/NĐ-CP)"
updated: 2026-12-13
commit: cc86ae73
status: living
covers:
  - liva-ui/src/components/PrivacyNoticePanel.vue
  - liva-native-core/src/db/deletion.rs
  - liva-native-core/src/consent.rs
  - liva-native-core/src/tts/vieneu/enroll.rs
  - liva-ui/src/cup/cupPresence.ts
---

# Phụ lục tuân thủ dữ liệu cá nhân (R8-19)

Tài liệu này đối chiếu hiện trạng xử lý dữ liệu cá nhân của Lyra trên mã nguồn `cc86ae73` với khung pháp lý bảo vệ dữ liệu cá nhân của Việt Nam (**Luật số `91/2025/QH15`** và **Nghị định số `356/2025/NĐ-CP`**), thay thế các nhắc cũ về Nghị định `13/2023/NĐ-CP` trong tài liệu lưu trữ trước đó.

> **Lưu ý phạm vi:** tài liệu chỉ ghi nhận kết quả đối chiếu kỹ thuật từ mã nguồn và thông tin văn bản pháp luật đã xác minh từ nguồn chính thức (K124). Các điều khoản chưa tải và đọc trực tiếp tệp PDF toàn văn ký số được đánh dấu rõ là **`chưa xác minh nguyên văn`**.

---

## 1. Văn bản pháp luật đã xác minh từ nguồn chính thức

| Tiêu chí | Luật Bảo vệ dữ liệu cá nhân | Nghị định quy định chi tiết |
|---|---|---|
| **Số hiệu** | **`91/2025/QH15`** | **`356/2025/NĐ-CP`** |
| **Tên văn bản** | Luật Bảo vệ dữ liệu cá nhân | Nghị định quy định chi tiết một số điều và biện pháp thi hành Luật Bảo vệ dữ liệu cá nhân |
| **Cơ quan ban hành** | Quốc hội khóa XV (Chủ tịch Quốc hội Trần Thanh Mẫn ký) | Chính phủ |
| **Ngày ban hành** | `26/06/2025` | `31/12/2025` |
| **Ngày có hiệu lực** | `01/01/2026` | `01/01/2026` |
| **Công báo / Hiệu lực thay thế** | Công báo số `971 + 972` năm 2025 (`congbao.chinhphu.vn`); bố cục 5 chương, 39 điều (Ch. I: Đ1–8; Ch. II: Đ9–32; Ch. III: Đ33–35; Ch. IV: Đ36–37; Ch. V: Đ38–39) | Thay thế Nghị định số `13/2023/NĐ-CP` ngày `17/04/2023` từ `01/01/2026` |
| **Nguồn chính thức đã đối chiếu** | Cổng Thông tin điện tử Chính phủ (`chinhphu.vn`), Cổng Bộ Công an (`bocongan.gov.vn`), Cổng Pháp luật (`phapluat.gov.vn`), Hệ thống Công báo (`congbao.chinhphu.vn`) | Cổng Thông tin điện tử Chính phủ (`chinhphu.vn`), Cổng cơ quan nhà nước (`caa.gov.vn`, `hochiminhcity.gov.vn`, `ninhbinh.gov.vn`) |
| **Nội dung đã xác minh** | - Quyền cơ bản của chủ thể dữ liệu (nhóm điều đầu, gồm Điều 4): quyền được biết, đồng ý hoặc rút lại đồng ý, truy cập/xem/chỉnh sửa, xóa, hạn chế xử lý, phản đối xử lý, khiếu nại/tố cáo/bồi thường.<br>- Chuyển dữ liệu cá nhân xuyên biên giới (**Khoản 6 Điều 20**): miễn lập hồ sơ đánh giá tác động chuyển dữ liệu xuyên biên giới trong các trường hợp luật định, bao gồm trường hợp *chủ thể dữ liệu cá nhân tự chuyển dữ liệu cá nhân của mình xuyên biên giới*.<br>- Bảo vệ **dữ liệu sinh trắc học** (**Điều 31**, **Khoản 4 Điều 31**): thuộc tính vật lý/đặc điểm sinh học cá biệt (vân tay, khuôn mặt, mống mắt, giọng nói…); yêu cầu bảo mật vật lý với thiết bị lưu trữ/truyền tải, hạn chế quyền truy cập, thiết lập hệ thống theo dõi phòng ngừa/phát hiện xâm phạm, tuân thủ tiêu chuẩn liên quan và thông báo cho chủ thể dữ liệu khi xảy ra sự cố gây thiệt hại. | - Thay thế NĐ `13/2023/NĐ-CP` từ `01/01/2026`.<br>- Quy định chi tiết phân loại dữ liệu cá nhân cơ bản và nhạy cảm, hồ sơ đánh giá tác động xử lý/chuyển dữ liệu ra nước ngoài, quyền của chủ thể dữ liệu và biện pháp bảo vệ.<br>- Quy định thời hạn tối đa **72 giờ** kể từ khi phát hiện sự cố lộ, mất dữ liệu cá nhân nhạy cảm (gồm dữ liệu sinh trắc học, dữ liệu vị trí…) phải thông báo tới cơ quan chuyên trách bảo vệ dữ liệu cá nhân (Cục An ninh mạng và phòng, chống tội phạm sử dụng công nghệ cao — Bộ Công an) và/hoặc chủ thể dữ liệu bị ảnh hưởng. |
| **Phần `chưa xác minh nguyên văn`** | Chưa tải và đọc tệp PDF toàn văn ký số từ `vanban.chinhphu.vn` / `congbao.chinhphu.vn`. Câu chữ cụ thể về: phạm vi miễn trừ xử lý cho mục đích cá nhân/gia đình; số điều/khoản chi tiết từng quyền (gồm quyền cung cấp/xuất bản sao); điều khoản dữ liệu trẻ em, ghi âm/ghi hình, chế tài hành chính; và ngưỡng miễn/giảm nghĩa vụ theo quy mô tổ chức đều là **`chưa xác minh nguyên văn`**. | Chưa tải và đọc tệp PDF toàn văn ký số. Số điều chi tiết, danh mục liệt kê đầy đủ từng loại dữ liệu cá nhân nhạy cảm, thời hạn cụ thể để đáp ứng yêu cầu xem/cung cấp/chỉnh sửa/xóa của chủ thể dữ liệu, và biểu mẫu hồ sơ đánh giá tác động (DPIA/TIA) đều là **`chưa xác minh nguyên văn`**. |

*Ghi chú ngoài phạm vi phụ lục này:* hệ thống pháp luật Việt Nam còn có Luật Trí tuệ nhân tạo số `134/2025/QH15` (`chưa xác minh` trong đợt đối chiếu này).

---

## 2. Dữ liệu Lyra xử lý: cục bộ so với rời máy

### 2.1 Hai bối cảnh vận hành cần tách bạch

1. **Bối cảnh A — Sử dụng cá nhân trên thiết bị riêng (mô hình mặc định của bản hiện tại):** người dùng tự cài và chạy cục bộ trên PC Windows / Cốc Pi 5. Không có telemetry gửi về nhà phát triển và không có trình cập nhật tự kết nối ngầm (`liva-ui/tests/components/k43PrivacyNotice.test.ts`). Khi chính người dùng chủ động bật dịch vụ ngoài (Telegram, thời tiết, định vị IP, server MCP ngoài), đó là thao tác do chính chủ thể dữ liệu kích hoạt. Rủi ro vẫn có nếu **người thứ ba** (người thân, khách) nói trước micro/Cốc hoặc nếu người dùng nhập giọng của người khác vào tính năng nhân bản giọng.
2. **Bối cảnh B — Phát hành công khai rộng rãi hoặc triển khai nhiều người dùng / có hạ tầng đám mây:** phần mềm cần sẵn đủ cơ chế kỹ thuật để bên triển khai và người dùng thực thi quyền được biết, đồng ý, xuất/xóa dữ liệu, bảo vệ sinh trắc học (Điều 31) và xử lý sự cố.

### 2.2 Bản đồ loại dữ liệu và nơi lưu trữ

| Loại dữ liệu | Phân loại dự kiến theo Luật 91/2025 | Xử lý cục bộ hay rời máy? | Lưu trữ & mã hóa trong mã nguồn |
|---|---|---|---|
| **Giọng nói hội thoại (PCM 16 kHz)** | Dữ liệu cá nhân (tiềm ẩn đặc trưng sinh trắc học nếu trích xuất/lưu nhận dạng) | **Cục bộ** cho VAD, khử ồn GTCRN, STT (Nemotron / Parakeet), wake-word (`liva-native-core/src/wake.rs#WakeGate::from_env`). Truyền trong LAN nội bộ đã mã hóa TLS 1.3 mTLS giữa Pi Cốc và PC (`crates/liva-cup-bridge/` ↔ `liva-native-core/src/cup/server.rs`). **Chỉ rời máy Internet** nếu người dùng tự bật kênh Telegram (`liva-native-core/src/telegram.rs`). | Đường thoại thường chỉ giữ âm thanh trong RAM khi suy luận rồi chuyển thành văn bản, không ghi tệp WAV hội thoại ra đĩa. |
| **Lịch sử hội thoại (văn bản)** | Dữ liệu cá nhân cơ bản (có thể chứa thông tin nhạy cảm do người dùng tự nhập) | **Cục bộ mặc định** (LLM Gemma-4 chạy tại chỗ). **Chỉ rời máy** khi người dùng tự bật Telegram (`api.telegram.org`), hỏi thời tiết (`open-meteo.com`, chỉ gửi địa danh), gửi nháp Messenger qua Chrome CDP (`messenger.com`), hoặc gọi server MCP ngoài do người dùng tự khai báo (`liva-native-core/src/mcp/client.rs`). Khoá API đám mây hiện chỉ lưu trong Stronghold vault, chưa nối vào đường chat chính. | Lưu trong `structured_memory.sqlite`: nội dung lượt hội thoại (`vectors_meta`, `type='conversation_turn'`) và checkpoint (`agent_checkpoints.state_json`) **luôn mã hóa AES-256-GCM** (khoá từ `LIVA_ENCRYPTION_KEY` hoặc DPAPI tài khoản Windows). Bảng siêu dữ liệu `events` và bảng `timers` lưu dạng thường. |
| **Ký ức dài hạn & Hồ sơ người dùng** | Dữ liệu cá nhân cơ bản | **Cục bộ** mặc định (embedder `multilingual-e5-small` chạy ONNX tại chỗ). | `facts.value` **mã hóa AES-256-GCM**. Đồ thị tri thức `l3_nodes`/`l3_edges`, tệp `user_profile.json` (`liva-native-core/src/commands/config.rs#user_profile_path`), và Obsidian vault (`liva-native-core/src/paths.rs`) hiện **lưu dạng thường**. |
| **Quan sát màn hình thụ động (U20) & đọc chữ cửa sổ** | Tiềm ẩn dữ liệu cá nhân nhạy cảm | **Cục bộ**, **tắt mặc định** (`liva-native-core/src/visual_memory/mod.rs`). Qua hàng rào 4 lớp quyền riêng tư (`liva-native-core/src/visual_memory/policy.rs#PrivacyPolicy::evaluate_and_sanitize`: chặn cửa sổ nhạy cảm, lọc ô mật khẩu/offscreen, `SecretScrubber`, BLAKE3). | Lưu trong bảng `visual_observations` — **luôn mã hóa AES-256-GCM**. Chỉ bật sau khi người dùng xác nhận qua hộp thoại gốc của hệ điều hành (`liva-desktop/src-tauri/src/lib.rs#CONSENT_CHANGED_EVENT`). |
| **Khung hình camera của Cốc (hiện diện)** | Tiềm ẩn **dữ liệu sinh trắc học khuôn mặt** nếu trích xuất/lưu nhận dạng (Điều 31) | **Cục bộ trong RAM trên Cốc — không lưu đĩa, không gửi ảnh.** `liva-ui/src/cup/cupPresence.ts#CupPresenceTracker` chỉ phát trạng thái `present`/`away`; công cụ camera trên cầu nối bị tắt cứng ở v1 (`crates/liva-cup-bridge/src/mcp.rs`, `camera_tool_enabled = false`). Phần cứng Pi Camera chưa được quyết định mua (K81). | **Không lưu đĩa.** |
| **Nhân bản giọng nói VieNeu (đã có) & Dấu giọng người nói N79 (chưa làm)** | **Dữ liệu sinh trắc học — dữ liệu cá nhân nhạy cảm** (Điều 31 Luật 91/2025/QH15) | **Cục bộ** (ONNX trên máy).<br>- **N79 (Speaker-ID):** chưa triển khai mã (mới hoàn tất nghiên cứu K69, chờ quyết định chủ dự án).<br>- **VieNeu voice clone:** tải opt-in, trích `speaker_embedding` + `moss_ref_codes` từ tệp WAV do người dùng chọn (`liva-native-core/src/tts/vieneu/enroll.rs#enroll_custom_voice`). | - N79: chưa lưu dữ liệu.<br>- VieNeu voice clone: `liva-native-core/src/tts/vieneu/enroll.rs#save_custom_voices_atomic` hiện ghi JSON chứa `speaker_embedding` **dạng thường (chưa mã hóa)**; đã có hàm xóa `liva-native-core/src/tts/vieneu/enroll.rs#delete_custom_voice_entry`. |
| **Vị trí thô theo IP** | Dữ liệu vị trí (nhóm nhạy cảm theo Luật 91/2025) | `liva-native-core/src/integrations/geolocation.rs` lùi về `false` khi thiếu tệp cấu hình, nhưng trên `cc86ae73` cả `data/liva-config.json:42` lẫn `liva-native-core/src/commands/config.rs:330` đang đặt `"geolocationEnabled": true` (đã mở `K131 PR 2` chờ chủ dự án để đưa về `false` opt-in). Khi bật, gọi `ipwho.is`. | Lưu cấu hình cục bộ trong `liva-config.json`. |
| **Khoá bí mật / token** | Dữ liệu xác thực | Lưu cục bộ; chỉ gửi tới đúng dịch vụ người dùng tự bật. Lỗi mạng Telegram đã qua bộ che `[REDACTED]` (`liva-native-core/src/telegram.rs#format_reqwest_error_redacted`). | Lưu mã hóa trong Stronghold vault (`liva_vault.app`); có hàm xóa `liva-desktop/src-tauri/src/lib.rs#delete_vault_secret`. |
| **Tải mô hình AI lúc setup** | Không chứa nội dung hội thoại (chỉ địa chỉ IP khi tải HTTP) | Chỉ kết nối `huggingface.co`, `github.com`, `raw.githubusercontent.com` khi người dùng bấm tải (`data/models-manifest.json`, `liva-native-core/src/setup/mod.rs`), đối chiếu SHA-256 bắt buộc. | Lưu trọng số tại thư mục `models/` / `ai.localModelsDir`. |

---

## 3. Bảng kiểm tuân thủ

Nhãn trạng thái dùng theo quy ước tại [docs/README.md](../README.md#42-nhãn-trạng-thái): **`[OK]`** (đã có trên đường chạy mặc định), **`[MỘT PHẦN]`** (đã có một phần cơ chế hoặc mới tắt mặc định / thiếu giao diện đầu-cuối), **`[THIẾU]`** (chưa có trên `main`). Các nghĩa vụ không phát sinh trong Bối cảnh A được ghi rõ điều kiện áp dụng.

| # | Nghĩa vụ liên quan (Luật 91/2025/QH15 & NĐ 356/2025/NĐ-CP) | Nhãn | Bằng chứng mã nguồn / tài liệu | Phần thiếu cụ thể |
|---|---|---|---|---|
| 1 | **Quyền được biết & Thông báo quyền riêng tư** (Luật 91/2025/QH15, nhóm quyền Điều 4) | **[MỘT PHẦN]** | K43: `liva-ui/src/components/PrivacyNoticePanel.vue#PRIVACY_NETWORK_ITEMS`, `liva-ui/src/components/dashboard/SettingsView.vue`, `liva-ui/tests/components/k43PrivacyNotice.test.ts` (tự động kiểm đối chiếu mọi URL ngoài trong mã nguồn). | Mới đặt trong Cài đặt, chưa hiển thị ở màn hình lần chạy đầu (`liva-ui/public/setup.html`); chưa có mục giải thích cho nhân bản giọng VieNeu, camera hiện diện Cốc, hay dấu giọng N79 tương lai; chưa có mẫu thông báo cho người khác trong phòng khi đặt Cốc. |
| 2 | **Quyền đồng ý & rút lại sự đồng ý** (tự nguyện, rõ ràng, tách riêng dữ liệu nhạy cảm) | **[MỘT PHẦN]** | U20: mặc định tắt, bật qua `consent:grant` bắt buộc hộp thoại gốc OS và rút lại qua `consent:revoke` (`liva-native-core/src/consent.rs`, `liva-desktop/src-tauri/src/lib.rs#CONSENT_CHANGED_EVENT`, `liva-ui/src/composables/consentStateSync.ts`). K57 hồ sơ người dùng: có thông báo + nút tắt trong `liva-ui/src/components/dashboard/UserProfile.vue`. Telegram, Body Link và OpenAI API đều tắt mặc định. | Trên `cc86ae73`, `data/liva-config.json:42` và `liva-native-core/src/commands/config.rs:330` vẫn để `"geolocationEnabled": true` (chỉ fallback khi thiếu tệp trong `liva-native-core/src/integrations/geolocation.rs` là `false`; việc đưa `geolocationEnabled` về opt-in đang ở `K131 PR 2` chờ chủ dự án); chưa có hộp thoại xác nhận quyền sử dụng giọng & cảnh báo sinh trắc học trước khi gọi `liva-native-core/src/tts/vieneu/enroll.rs#enroll_custom_voice`; chưa có cơ chế ghi nhận/kiểm soát sự đồng ý của người thứ ba trong phòng khi dùng micro/camera Cốc. |
| 3 | **Quyền truy cập, xem & xuất bản sao dữ liệu** (Luật 91/2025/QH15; thời hạn cụ thể ở NĐ 356/2025 `chưa xác minh nguyên văn`) | **[THIẾU]** | Đã có xem ký ức ở `liva-ui/src/components/dashboard/MemoryViewer.vue` và xem/sửa hồ sơ ở `liva-ui/src/components/dashboard/UserProfile.vue` (`liva-native-core/src/commands/config.rs#update_user_profile_at`). | Xuất lịch sử hội thoại JSON/Markdown kèm denylist (N59 / K59) chưa vào `main` (chuỗi PR K59 chưa hoàn tất merge); chưa có chức năng xuất gộp toàn bộ dữ liệu cá nhân một lần (hội thoại + ký ức L2/L3 + hồ sơ + U20). |
| 4 | **Quyền chỉnh sửa & xóa dữ liệu / xóa ký ức** (N59/K59, N77, K51, U20) | **[MỘT PHẦN]** | Lõi xóa: `liva-native-core/src/db/deletion.rs#delete_conversation`, `liva-native-core/src/db/deletion.rs#delete_subject` (gồm xóa sạch L3 `l3_nodes`/`l3_edges` theo scope K51 và `wal_checkpoint(TRUNCATE)`), `liva-native-core/src/db/deletion.rs#sweep_conversation_retention`. Giao diện: xóa từng sự thật (N77) trong `liva-ui/src/components/dashboard/MemoryViewer.vue`, xóa theo chủ thể trong `liva-ui/src/components/dashboard/SettingsView.vue`, `consent:purge` cho U20, xóa giọng nhân bản `liva-native-core/src/tts/vieneu/enroll.rs#delete_custom_voice_entry`, xóa bí mật `liva-desktop/src-tauri/src/lib.rs#delete_vault_secret`. | Chưa có giao diện xem và xóa từng phiên hội thoại N59/K59 trên `main`; chưa có thao tác xóa đồng bộ một lần bao phủ cả SQLite, `user_profile.json`, tệp giọng nhân bản VieNeu và `liva_vault.app`. |
| 5 | **Biện pháp bảo mật lưu trữ & cô lập chủ thể** (Luật 91/2025/QH15) | **[MỘT PHẦN]** | Mã hóa AES-256-GCM luôn bật cho hội thoại, `facts.value`, checkpoints, outbox, `visual_observations`; Stronghold vault cho bí mật; cô lập phạm vi bộ nhớ và chặn ghi hồ sơ từ nhóm Telegram / `openai_api` (`liva-native-core/src/agent/graph/memory_scope.rs#classify_profile_write_clearance`); che bí mật log (`liva-native-core/src/telegram.rs#format_reqwest_error_redacted`). | `l3_nodes`/`l3_edges`, `events`, `timers`, `user_profile.json` và tệp giọng nhân bản VieNeu lưu dạng thường chưa mã hóa; chưa zeroize khóa trong RAM và chưa chuyển quản lý khóa sang Windows Credential Manager (`R8-23`); `cua_inspect_ui` đọc chữ màn hình bên thứ ba vào ngữ cảnh LLM chưa có lớp siết quyền sau khi đọc dữ liệu không tin cậy (`R8-19`). |
| 6 | **Bảo vệ dữ liệu sinh trắc học — Dấu giọng N79 & Nhân bản giọng VieNeu** (Điều 31, Khoản 4 Điều 31 Luật 91/2025/QH15) | **[THIẾU]** *(VieNeu voice clone)* · *không áp dụng hiện tại cho N79 (chưa có mã)* | N79 mới dừng ở nghiên cứu K69 (chưa lưu dấu giọng, chờ quyết định chủ dự án). VieNeu voice clone đã có hàm xóa `liva-native-core/src/tts/vieneu/enroll.rs#delete_custom_voice_entry`. | Tệp giọng nhân bản VieNeu chứa `speaker_embedding` đang lưu JSON dạng thường không mã hóa (`liva-native-core/src/tts/vieneu/enroll.rs#save_custom_voices_atomic`) — thiếu mã hóa tại chỗ, hạn chế truy cập và nhật ký theo dõi theo tinh thần Điều 31 (đã tách thành K135). Nếu triển khai N79 về sau, bắt buộc áp dụng cùng chuẩn bảo vệ sinh trắc học. |
| 7 | **Bảo vệ hình ảnh / khuôn mặt từ camera Cốc** (Điều 31 Luật 91/2025/QH15) | **[OK]** *(nguyên tắc không lưu/không gửi ảnh)* · **[THIẾU]** *(đèn báo & thông báo nếu lắp camera)* | `liva-ui/src/cup/cupPresence.ts#CupPresenceTracker` chỉ xuất sự kiện `present`/`away`, không lưu và không gửi khung hình; `crates/liva-cup-bridge/src/mcp.rs` đặt cứng `camera_tool_enabled = false`. | Nếu chủ dự án quyết định lắp Pi Camera (K81): thiếu cửa trập vật lý, đèn/biểu tượng báo camera đang mở, mặc định tắt và cập nhật Thông báo Quyền riêng tư K43. |
| 8 | **Chuyển dữ liệu xuyên biên giới & hồ sơ đánh giá tác động (DPIA / TIA)** (Điều 20, Khoản 6 Điều 20 Luật 91/2025/QH15 & NĐ 356/2025/NĐ-CP) | **[OK]** *(không áp dụng cho nhà phát triển ở Bối cảnh A)* · **[THIẾU]** *(nếu sang Bối cảnh B đám mây/thương mại)* | Không có telemetry/máy chủ trung tâm (`liva-ui/tests/components/k43PrivacyNotice.test.ts`). Khoản 6 Điều 20 Luật 91/2025/QH15 miễn hồ sơ đánh giá tác động chuyển dữ liệu xuyên biên giới khi chủ thể dữ liệu tự chuyển dữ liệu của mình. | Nếu phát hành Bối cảnh B (vận hành máy chủ hoặc định tuyến mặc định qua API nước ngoài): thiếu hồ sơ DPIA và TIA nộp cơ quan chuyên trách theo NĐ `356/2025/NĐ-CP` (biểu mẫu chi tiết `chưa xác minh nguyên văn`). |
| 9 | **Thông báo sự cố lộ, mất dữ liệu nhạy cảm trong 72 giờ** (Khoản 4 Điều 31 Luật 91/2025/QH15 & NĐ 356/2025/NĐ-CP) | **[MỘT PHẦN]** *(không áp dụng cho nhà phát triển ở Bối cảnh A)* · **[THIẾU]** *(tài liệu ứng phó sự cố)* | Đã có che bí mật log và yêu cầu token `>= 32` ký tự cho cổng OpenAI cục bộ (`liva-native-core/src/openai_api.rs`). | Chưa có mục hướng dẫn người dùng tự xử lý sự cố (thu hồi token, xoay khóa, xóa DB) trong [05-sao-luu-va-xu-ly-su-co.md](../03-phat-trien-van-hanh/05-sao-luu-va-xu-ly-su-co.md); chưa có audit log phát hiện xâm phạm cho dữ liệu sinh trắc học nếu triển khai Bối cảnh B. |
| 10 | **Dữ liệu trẻ em & người thứ ba không tham gia cài đặt** (Luật 91/2025/QH15 — chi tiết ngưỡng tuổi `chưa xác minh nguyên văn`) | **[THIẾU]** | Chưa có chế độ khách/trẻ em tách biệt trên micro desktop và Cốc. | Thiếu khuyến cáo độ tuổi ở màn hình thiết lập lần đầu và cơ chế tắt ghi nhớ cho khách/trẻ em (liên hệ với N79 / K69 nếu triển khai). |

---

## 4. Danh sách việc cần làm

*(Chỉ liệt kê theo mã đề xuất `R8-*` hoặc mã thẻ liên quan; không tự đặt hạn.)*

- **`K131 PR 2` (`R8-4`, chờ chủ dự án duyệt):** đưa `geolocationEnabled` và `vieneuEnabled` trong `data/liva-config.json` và `liva-native-core/src/commands/config.rs` từ `true` về `false` (opt-in) để khớp thực tế với thông báo quyền riêng tư và tài liệu.
- **`K135` (`R8-23` phần nhỏ, phát hiện từ K124):** mã hóa tệp lưu dữ liệu nhân bản giọng VieNeu (`speaker_embedding` / WAV tham chiếu) bằng lớp AES-256-GCM hiện có của lõi và xóa/bảo vệ bản rõ trên đĩa.
- **`K59` (chuỗi PR 1–4, N59):** hoàn tất merge lưu trữ, IPC xuất JSON/Markdown, nối dây và giao diện xem/xuất/xóa từng cuộc hội thoại.
- **`R8-19` (phần bảo mật thực thi & quyền riêng tư):**
  - siết quyền công cụ sau khi LLM đọc dữ liệu không tin cậy (như nội dung màn hình từ `cua_inspect_ui` hoặc kết quả MCP ngoài);
  - bổ sung mục nhân bản giọng VieNeu, camera hiện diện Cốc và hướng dẫn người thứ ba vào `PrivacyNoticePanel.vue` (K43), cân nhắc hiển thị tóm tắt quyền riêng tư ở lần chạy đầu `setup.html`;
  - thêm mục hướng dẫn phản ứng sự cố lộ token/khóa vào [05-sao-luu-va-xu-ly-su-co.md](../03-phat-trien-van-hanh/05-sao-luu-va-xu-ly-su-co.md);
  - rà và tải toàn văn PDF ký số của Luật `91/2025/QH15` (Công báo `971 + 972/2025`) và Nghị định `356/2025/NĐ-CP` để đóng toàn bộ điểm đang ghi `chưa xác minh nguyên văn` trước khi phát hành công khai.
- **`R8-23` (bộ nhớ & khóa):** mã hóa bảng đồ thị tri thức `l3_nodes`/`l3_edges` và `user_profile.json`, zeroize khóa trong RAM và chuyển quản lý khóa sang Windows Credential Manager.
- **`K69` (N79 — chờ chủ dự án) & `K81` (N43 — chờ chủ dự án):** nếu chủ dự án quyết định triển khai nhận diện giọng người nói hoặc lắp camera cho Cốc, thiết kế ngay từ đầu ở trạng thái mặc định tắt, có xác nhận rõ ràng, mã hóa lưu trữ sinh trắc học (N79), cửa trập/đèn báo vật lý (K81), nhật ký kiểm tra và xóa một thao tác.

---

**Không phải tư vấn pháp lý; cần người có chuyên môn xác nhận.**

---

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — lộ trình các mốc và tiêu chí nghiệm thu (`N59`, `N70`, `N77`, `N79`, `N43`)
- [09-nghien-cuu-phat-hanh-beta-windows.md](./09-nghien-cuu-phat-hanh-beta-windows.md) — nghiên cứu phát hành Beta Windows và nền tảng K43 (`R6-9`)
- [03-kien-truc-bo-nho-da-tang.md](../01-kien-truc/03-kien-truc-bo-nho-da-tang.md) — kiến trúc lưu trữ, mã hóa và xóa dữ liệu bộ nhớ L0–L3
- [05-sao-luu-va-xu-ly-su-co.md](../03-phat-trien-van-hanh/05-sao-luu-va-xu-ly-su-co.md) — sao lưu cơ sở dữ liệu và xử lý sự cố vận hành
- [06-huong-dan-nguoi-dung-coc-lyra.md](../03-phat-trien-van-hanh/06-huong-dan-nguoi-dung-coc-lyra.md) — vận hành Cốc Lyra và xóa dữ liệu quan sát U20
