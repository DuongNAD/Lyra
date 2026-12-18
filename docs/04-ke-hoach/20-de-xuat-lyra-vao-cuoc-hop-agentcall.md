---
title: "Đề xuất: Lyra vào cuộc họp trực tuyến, đối chiếu AgentCall"
updated: 2026-12-17
commit: 7c9f5e1a
status: living
covers:
  - liva-native-core/src/skills/loader.rs
  - liva-native-core/src/commands/skill_store.rs
---

# Đề xuất: Lyra vào cuộc họp trực tuyến, đối chiếu AgentCall

Ngày 17/12/2026 chủ dự án nhận một thư giới thiệu sản phẩm AgentCall và hỏi hai điều: có nên làm AgentCall thành một skill cho Lyra không, và có kết hợp được gì không. Tài liệu này ghi lại kết quả đọc repo, đối chiếu với Lyra, ba hướng có thể đi, các đề xuất `R9-1`…`R9-5` và câu hỏi chờ chủ dự án chốt. **Chưa có việc nào ở đây được nhận làm.**

Cách đọc:

- Phía AgentCall: đọc repo `github.com/pattern-ai-labs/agentcall` tại commit `b8cd117` (bản 1.1.28, 16/12/2026). **Không chạy script nào, không tạo tài khoản, không vào cuộc họp thử.** Mọi con số về AgentCall là số do bên đó công bố, chưa đo.
- Phía Lyra: đối chiếu với code ở `7c9f5e1a`.

## 1. AgentCall là gì

AgentCall cho một agent lập trình (Claude Code, Codex, Gemini CLI…) vào Google Meet, Zoom hoặc Microsoft Teams như một người dự họp: nghe, nói, xem màn hình được chia sẻ, chia sẻ màn hình, nhắn trong khung chat.

| Mục | Nội dung (theo `README.md` và `SKILL.md` của repo) |
|---|---|
| Giấy phép | MIT, nhưng chỉ cho **phần client** trong repo |
| Phần chạy thật | Dịch vụ trả phí `api.agentcall.dev`: đưa bot vào cuộc họp, chép lời, đọc chữ thành tiếng. Phần này không mở mã |
| Thành phần trong repo | Một tệp `SKILL.md` theo chuẩn Agent Skills (16 482 từ, đếm bằng `wc -w`), các script cầu nối Python và Node, 7 mẫu giao diện, 8 ví dụ |
| Cách agent nói chuyện với cầu nối | Mỗi dòng stdin là một lệnh JSON, mỗi dòng stdout là một sự kiện JSON. Cầu nối giữ một WebSocket tới máy chủ của họ |
| Khoá | Một API key, lưu ở `~/.agentcall/config.json` hoặc biến `AGENTCALL_API_KEY` |
| Giá | Gói cơ bản 6 giờ họp, 1 cuộc gọi cùng lúc; sau đó tính theo phút. Giọng "realtime" tính thêm theo phút |
| Kiểu hiện diện | `audio` (chỉ tiếng), `webpage-av` (tiếng + hình đại diện), `webpage-av-screenshare` (thêm chia sẻ màn hình) |
| Cách điều khiển giọng | `direct`: agent tự quyết từng câu. `collaborative`: dịch vụ của họ tự canh lượt nói. `realtime` (mặc định): giọng của bot tự trả lời câu dễ, việc khó thì hỏi agent |

## 2. Đối chiếu với Lyra

### 2.1 Không dùng được như một skill có sẵn

Kho skill của Lyra đọc đúng định dạng `SKILL.md` của Claude Code (`liva-native-core/src/skills/loader.rs#load_skill_tree`), nên về hình thức nó nạp được tệp `SKILL.md` của AgentCall. Nhưng nạp vào không làm Lyra vào họp được, vì hai lẽ:

1. **Kho skill không thực thi gì.** Các lệnh của kho chỉ đồng bộ, liệt kê, xếp hạng và ghi tín hiệu (`liva-native-core/src/commands/skill_store.rs`). Không có chỗ nào chạy script hay giữ một tiến trình con sống suốt cuộc họp.
2. **Tệp quá dài cho model của Lyra.** `SKILL.md` có 16 482 từ. Ngân sách prompt mặc định của Lyra là 3 583 token (`n_ctx` 4096 trừ 512 để sinh, xem [harness](../01-kien-truc/05-harness-va-system-prompt.md) mục 5). Số từ đã lớn hơn ngân sách token nhiều lần, nên không cần đếm token cũng biết là không vừa.

AgentCall được thiết kế cho một agent lớn trên cloud đọc hướng dẫn rồi tự điều khiển cầu nối. Lyra chạy gemma-4-E4B cục bộ, không đóng được vai đó.

### 2.2 Bảng đối chiếu

| Tiêu chí | AgentCall | Lyra | Hệ quả nếu kết hợp |
|---|---|---|---|
| Âm thanh cuộc họp đi đâu | Qua máy chủ `api.agentcall.dev` theo thời gian thực | Mặc định ở trên máy ([tuân thủ dữ liệu cá nhân](./18-tuan-thu-du-lieu-ca-nhan.md) mục 2) | Không tránh được với một bot họp: tiếng của **mọi người dự họp** rời máy |
| Lưu bản chép | `README.md` ghi "not permanently stored". Mục "Transcript Retrieval" của `SKILL.md` ghi bên hạ tầng giữ bản chép theo `transcript_retention_hours`, mặc định 24 giờ, tối đa 7 ngày | Hội thoại và lịch sử trong Lyra được mã hoá AES-256-GCM ([tuân thủ dữ liệu cá nhân](./18-tuan-thu-du-lieu-ca-nhan.md) mục 3) | Hai câu của chính họ phải đọc cùng nhau: không lưu lâu dài, nhưng vẫn giữ ít nhất 24 giờ nếu không đặt khác |
| Nhận dạng tiếng Việt | Ví dụ `examples/notetaker-multilingual` của họ nói thẳng STT có sẵn "English-focused" | Parakeet tiếng Việt chạy cục bộ (`liva-native-core/src/stt/mod.rs#SttManager::active_vietnamese_engine`) | Muốn nghe tiếng Việt thì phải lấy âm thanh thô về và để Lyra tự nhận dạng |
| Giọng đọc tiếng Việt | Danh sách giọng mẫu ở `references/api.md` chỉ có `en-us`, `en-gb`; tài liệu không nói có tiếng Việt | VieNeu, 24 kHz theo comment `// VieNeu TTS rate` trong `liva-native-core/src/webrtc/pipeline.rs` | Phải dùng chế độ "bring your own voice" (mục 3, hướng C) |
| Giọng "realtime" | Nhận danh sách ngôn ngữ tự do, không nhắc tiếng Việt | Không áp dụng | Chưa kiểm; nếu dùng thì giọng không phải của Lyra |
| Cổng mạng | Chế độ `audio`: chỉ kết nối ra ngoài. Chế độ có trang web: script dựng trang trên `127.0.0.1` rồi mở đường hầm ra ngoài | Lõi không mở cổng nào mặc định từ `f041c08` | Muốn có hình đại diện trong họp thì phải thêm một cổng cục bộ |
| Thư viện WebSocket | Python `websockets`, Node `ws` | `tokio-tungstenite` đã có trong workspace, hiện chỉ bật theo feature `messenger` (`liva-native-core/Cargo.toml`) | Viết bộ nối bằng Rust không cần thêm crate mới |
| Canh lượt nói khi đông người | `audience: team` chỉ trả lời khi được gọi tên | Có từ đánh thức (`liva-native-core/src/wake.rs#normalize_for_match`) và Smart Turn để nhận biết hết lượt. Tài liệu chưa mô tả chế độ nào cho cuộc nói chuyện nhiều người | Trong họp nhóm, Lyra phải chỉ lên tiếng khi được gọi tên; cần thiết kế riêng |

## 3. Ba hướng có thể đi

### Hướng A — Công cụ riêng của chủ dự án, không đụng Lyra

Cài AgentCall làm plugin cho Claude Code hay Gemini CLI để agent lập trình dự các buổi họp của nhóm. Lyra không đổi gì.

- Được: rẻ, thử ngay được bằng gói miễn phí.
- Mất: tiếng và bản chép của buổi họp đi qua máy chủ của họ. Người dự họp cần biết có bot (bot hiện tên như một người dự).

### Hướng B — Mượn mẫu thiết kế, không phụ thuộc dịch vụ

Giấy phép MIT cho phép mượn ý tưởng và cả mã. Bốn mẫu đáng xét (nguồn: `references/guides/realtime-mode.md` và `references/guides/interruption-handling.md` của repo):

1. **Trả lời nhanh, việc khó thì giao đi.** Giọng nhanh tự đáp câu dễ. Cần dữ kiện hay công cụ thì gọi `ask_agent`, bên xử lý nhận cả đoạn hội thoại từ lần hỏi trước.
2. **Báo trạng thái trước, đáp án sau.** Bên xử lý gửi vài cập nhật `final: false` (bot đọc kiểu "đang kiểm tra"), rồi mới gửi đáp án. Bot không bao giờ nói đã xong khi việc chưa xong.
3. **Khoá danh sách ngôn ngữ trả lời.** Lý do họ nêu: STT đôi khi nghe nhầm vài chữ thành ngôn ngữ khác, rồi bot trả lời bằng ngôn ngữ đó.
4. **Biết câu nào bị ngắt.** Mỗi đoạn âm thanh mang `sentence_index`; khi bị chen ngang, trang báo lại câu số mấy và đã phát bao lâu.

Đối chiếu với Lyra:

- Mẫu 4 Lyra đã có ở dạng khác: `SpokenTracker` đếm số mệnh đề người dùng đã nghe; `liva-native-core/src/agent/graph/heard_reply.rs#interrupted_turn_recovery` (N23) và `liva-native-core/src/agent/graph/heard_reply.rs#reconcile_interrupted_turn` (M44) rút lịch sử về đúng số mệnh đề đó. Không cần mượn.
- Mẫu 1–3 hợp với thiết kế định tuyến theo lượt ở [đề xuất harness](./02-de-xuat-harness-va-prompt.md) mục 2: nhánh chậm (thị giác, công cụ, expert) có thể nói một câu chờ trước, và câu trả lời có thể bị khoá vào tiếng Việt hoặc tiếng Anh. Persona hiện dặn "xác nhận bằng vài chữ", nên câu chờ phải ngắn và nên do code chọn từ danh sách cố định thay vì để LLM sinh. Đây là nhận định, chưa đo.

### Hướng C — Tính năng "Lyra vào họp"

Dùng AgentCall chỉ làm đường truyền vào cuộc họp. Nghe, hiểu, nói vẫn do Lyra làm trên máy.

```mermaid
sequenceDiagram
    participant M as Cuộc họp (Meet/Zoom/Teams)
    participant A as Máy chủ AgentCall
    participant B as Bộ nối Rust (mới)
    participant L as Lõi Lyra (STT, LLM, VieNeu)
    M->>A: tiếng người dự họp
    A->>B: audio.chunk (PCM 16 kHz, s16le, mono)
    B->>L: mẫu f32 vào đường thoại
    L->>L: Parakeet → LLM → VieNeu (24 kHz)
    L->>B: âm thanh trả lời
    B->>B: đổi về 16 kHz, chia khung khoảng 200 ms
    B->>A: audio.inject (không đi trước quá khoảng 0,4 s)
    A->>M: giọng Lyra
    Note over B,A: Có người chen ngang → ngừng gửi, gửi audio.clear
```

Điểm kỹ thuật, theo tài liệu của họ:

- Tạo cuộc gọi ở chế độ `audio` với `audio_streaming: true` để nhận âm thanh thô, và `transcription: false` để không dùng STT tiếng Anh của họ. `audio_streaming` chỉ đặt được qua REST API, không có cờ dòng lệnh.
- `audio.chunk` và `audio.inject` chỉ đi trên WebSocket của cuộc gọi; các script cầu nối **không** nhận hai lệnh này qua stdin. Vì vậy bộ nối phải tự giữ WebSocket, không dùng lại script cầu nối được.
- Đường thoại của Lyra nhận mẫu `f32` (`liva-native-core/src/webrtc/voice_coordinator.rs#VoiceCoordinator::ingest_mic_chunk`), nên phải đổi từ PCM 16-bit.
- Chế độ `audio` không có hình đại diện. Muốn hiện avatar 3D của Lyra thì phải dùng chế độ trang web. Khi đó giọng phát từ chính trang, và phải mở thêm một cổng cục bộ cho đường hầm.

Điều kiện trước khi làm:

1. **Đồng ý của người dự họp.** Tiếng của họ rời máy, nên phải được báo trước. Đây là dữ liệu của người khác, không chỉ của chủ máy.
2. **Chuyển dữ liệu xuyên biên giới.** Theo [tuân thủ dữ liệu cá nhân](./18-tuan-thu-du-lieu-ca-nhan.md) mục 3, hàng 8, phần cho bối cảnh có hạ tầng đám mây phải được đánh giá riêng. Repo không ghi máy chủ đặt ở nước nào; chỉ ghi công ty ở San Francisco.
3. **Mặc định tắt**, bật bằng cài đặt rõ ràng. API key phải được lưu mã hoá, không để dạng rõ trong tệp cấu hình.
4. **Chi phí.** Hết 6 giờ miễn phí thì trả theo phút.

Công sức: **chưa ước lượng**. Muốn ước lượng có cơ sở thì làm `R9-2` trước.

## 4. Đề xuất

Theo quy ước của [lộ trình](./01-lo-trinh.md), chỉ hai đề xuất đầu bảng được lấy lên lộ trình.

| Mã | Việc | Loại | Điều kiện nghiệm thu kiểm được | Phụ thuộc |
|---|---|---|---|---|
| `R9-1` | Đưa mẫu 1–3 của hướng B vào thiết kế định tuyến theo lượt | Tài liệu | [Đề xuất harness](./02-de-xuat-harness-va-prompt.md) mục 2 có một tiểu mục ghi, cho từng mẫu: nhận hay không, lý do, và trường nào của hồ sơ lượt chịu ảnh hưởng | Không |
| `R9-2` | Thử khả thi tiếng Việt, ngoài lõi | Thử nghiệm | Một báo cáo có: (1) tệp WAV thu từ một cuộc họp thử nội bộ có đồng ý của người dự; (2) kết quả Parakeet trên tệp đó, chạy qua `liva-native-core/src/bin/wer_bench.rs` hoặc cách tương đương; (3) độ trễ từ lúc gửi `audio.inject` tới lúc nghe thấy trong cuộc họp, ghi rõ máy và cách đo | Chủ dự án tự tạo tài khoản và khoá |
| `R9-3` | Thiết kế chi tiết hướng C | Tài liệu | Có: luồng xin đồng ý, nơi lưu khoá, cách bật/tắt, cách canh lượt khi đông người, phần đánh giá theo tài liệu 18, và ước lượng công sức dựa trên số đo của `R9-2` | `R9-2`, câu hỏi `CD-AC1`, `CD-AC2` |
| `R9-4` | Bộ nối Rust cho chế độ `audio` | Code | Sau feature hoặc cờ, mặc định tắt; test với máy chủ giả cho `audio.chunk` → đường thoại và `audio.inject` có nhịp gửi đúng; `node scripts/e2e-gateway-ci.mjs` vẫn qua | `R9-3` được duyệt |
| `R9-5` | Thử hướng A cho cá nhân chủ dự án | Không đụng repo | Chủ dự án tự quyết; không có nghiệm thu trong repo | `CD-AC5` |

## 5. Câu hỏi chờ chủ dự án

| Mã | Câu hỏi | Các phương án | Ảnh hưởng nếu chọn sai |
|---|---|---|---|
| `CD-AC1` | Có cần Lyra vào cuộc họp không? Ai dùng, họp kiểu gì? | Không cần · Chỉ họp nội bộ · Lớp học hoặc buổi có người ngoài | Làm một tính năng không ai dùng, hoặc thiếu phần xin đồng ý cho người ngoài |
| `CD-AC2` | Chấp nhận tiếng của người dự họp đi qua máy chủ AgentCall không? | Chấp nhận khi có đồng ý · Không chấp nhận (dừng hướng C) | Trái nguyên tắc chạy cục bộ và tài liệu 18 |
| `CD-AC3` | Ngân sách cho thời gian họp sau gói miễn phí? | Chỉ dùng gói miễn phí · Có ngân sách theo tháng | Hết hạn mức giữa cuộc họp |
| `CD-AC4` | Có cần avatar 3D trong cuộc họp không? | Chỉ tiếng · Có avatar (phải mở cổng cục bộ, giọng phát từ trang) | Thêm bề mặt mạng, hoặc mất phần hình mà người dùng mong |
| `CD-AC5` | Có thử hướng A cho riêng mình không? | Có · Không | Không ảnh hưởng tới Lyra |
| `CD-AC6` | Xếp việc này ở đâu so với Mốc 4 "Cốc bản đầu"? | Sau Mốc 4 · Song song (chỉ `R9-1`) · Trước | Kéo người khỏi việc đang ưu tiên |

## 6. Không làm

- **Không nạp `SKILL.md` của AgentCall vào kho skill của Lyra.** Kho không có chỗ thực thi, và tệp không vừa ngân sách prompt (mục 2.1).
- **Không dùng STT và giọng đọc có sẵn của AgentCall cho tiếng Việt.** STT của họ thiên về tiếng Anh, danh sách giọng mẫu không có tiếng Việt.
- **Không đưa ký ức, ảnh màn hình hay dữ liệu cá nhân của chủ máy vào cuộc họp** khi chưa có quyết định riêng.
- **Không tạo tài khoản hay nhập khoá thay chủ dự án.**

## Liên quan

- [01-lo-trinh.md](./01-lo-trinh.md) — quy tắc lấy đề xuất lên lộ trình, danh sách "Không làm"
- [02-de-xuat-harness-va-prompt.md](./02-de-xuat-harness-va-prompt.md) — thiết kế định tuyến theo lượt mà `R9-1` bổ sung
- [03-doi-chieu-harness-ben-ngoai.md](./03-doi-chieu-harness-ben-ngoai.md) — đối chiếu các harness bên ngoài khác (Pipecat, LiveKit…)
- [08-nghien-cuu-luot-noi-tieng-viet.md](./08-nghien-cuu-luot-noi-tieng-viet.md) — nhận biết hết lượt và ngắt lời, liên quan tới canh lượt khi đông người
- [18-tuan-thu-du-lieu-ca-nhan.md](./18-tuan-thu-du-lieu-ca-nhan.md) — dữ liệu nào được rời máy, chuyển xuyên biên giới
- [../01-kien-truc/05-harness-va-system-prompt.md](../01-kien-truc/05-harness-va-system-prompt.md) — ngân sách prompt và persona as-built
