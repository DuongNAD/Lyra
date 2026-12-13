# LIVA Native Voice Pipeline — Architectural Overview

> [!CAUTION]
> **Đã gỡ các con số độ trễ chưa kiểm chứng khỏi bản vẽ kiến trúc (K131 / R8-4, 2026-12-13).**
> Các số độ trễ cụ thể từng khâu và tuyên bố "streaming 160 ms" của Parakeet trên đường thoại ở bản trước không có dữ liệu thô và lệch với mã sản xuất (Parakeet chạy whole-utterance sau `VadEnd` trong `liva-native-core/src/stt/mod.rs`). Xem số đo thật tại [`docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md`](../../docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.md) và [`docs/04-ke-hoach/01-lo-trinh.md`](../../docs/04-ke-hoach/01-lo-trinh.md) §2.

## 1. Tổng quan kiến trúc

The **LIVA Native Voice Conversation Pipeline** is a full-duplex conversational audio pipeline implemented natively in Rust (`liva-native-core`).

### Nguyên tắc thiết kế chính
1. **Full-Duplex Actor Model**: tách bạch nhận mic, DSP/VAD, nhận dạng tiếng nói, suy luận LLM và phát TTS với đồng bộ phiên nguyên tử.
2. **Adaptive Chunking**: chia đoạn sớm từ luồng token của LLM để bắt đầu tổng hợp TTS trong khi LLM tiếp tục sinh phần còn lại.
3. **Barge-In Preemption**: bộ đếm epoch phiên tăng đơn điệu giúp huỷ các tác vụ cũ và phát `OP_FLUSH` khi người dùng ngắt lời.
4. **Chuỗi dự phòng TTS**: **VieNeu-TTS (48 kHz, opt-in)** → **Piper VITS (22,05 kHz)** → **Kokoro-ONNX (24 kHz)**.

---

## 2. Luồng dữ liệu giữa các khâu

```mermaid
flowchart TD
    subgraph Client ["Client (Browser / AudioWorklet / Cup)"]
        MicIn["User Microphone (16kHz PCM16)"]
        SpeakerOut["Speaker Playback"]
    end

    subgraph Transport ["WebSocket / Body Link Transport"]
        OpMic["OP_MIC_IN"]
        OpFlush["OP_FLUSH (Session Epoch)"]
        OpSpk["OP_SPEAKER_OUT (Streaming PCM)"]
    end

    subgraph Stage1 ["Stage 1: DSP, VAD & Preemption"]
        GTCRN["GTCRN Denoiser & AEC"]
        SileroVAD["Silero VAD + Smart Turn (turn_taking)"]
        BargeIn["Barge-In Preemption\n(Epoch Increment + Abort Handles)"]
    end

    subgraph Stage2 ["Stage 2: Vietnamese STT"]
        Parakeet["Parakeet-CTC 0.6B\n(Whole-utterance after VadEnd)"]
        AntiHal["Anti-Hallucination Filter"]
    end

    subgraph Stage3 ["Stage 3: LLM Reasoning"]
        LlmRouter["LlamaRouterManager\nPrefix KV-Cache Reuse"]
        CoTFilter["VisibleOutputFilter (CoT Stripping)"]
        Chunker["Adaptive TtsChunker"]
    end

    subgraph Stage4 ["Stage 4: Vietnamese TTS"]
        Normalizer["Pure Rust Vietnamese Normalizer"]
        PiperTTS["Piper VITS (vi_VN-vais1000)"]
        VieNeuTTS["VieNeu-TTS (48kHz, opt-in)"]
        Crossfade["Crossfade Buffer"]
    end

    MicIn --> OpMic --> GTCRN --> SileroVAD
    SileroVAD -- SpeechStart --> BargeIn
    BargeIn --> OpFlush --> Client
    BargeIn -. Cancel Tasks .-> Parakeet
    BargeIn -. Cancel Tasks .-> LlmRouter
    BargeIn -. Cancel Tasks .-> PiperTTS

    SileroVAD -- SpeechEnd PCM --> Parakeet --> AntiHal --> LlmRouter
    LlmRouter --> CoTFilter --> Chunker --> Normalizer
    Normalizer --> PiperTTS
    Normalizer -. Opt-in .-> VieNeuTTS
    PiperTTS --> Crossfade
    VieNeuTTS --> Crossfade
    Crossfade --> OpSpk --> SpeakerOut
```

---

## 3. Máy trạng thái WebRTC Actor (`liva-native-core/src/webrtc/pipeline.rs`)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> VadStart: VadEvent::SpeechStart
    VadStart --> VadEnd: VadEvent::SpeechEnd
    VadEnd --> SttProcessing: feed_audio(pcm, true)
    SttProcessing --> LlmGenerating: Valid Transcript Emitted
    SttProcessing --> Idle: Empty Transcript / Suppressed
    LlmGenerating --> TtsSpeaking: Chunk 1 Synthesized
    TtsSpeaking --> Idle: Final Chunk Completed

    VadStart --> Interrupted: User Speaks During Generation/Playback
    LlmGenerating --> Interrupted: Barge-In Detected
    TtsSpeaking --> Interrupted: Barge-In Detected
    Interrupted --> Idle: Epoch Incremented + OP_FLUSH
```

### Monotonic Session Epoch Gating
1. `session_id` là bộ đếm nguyên tử (`Arc<AtomicU64>`).
2. Khi có ngắt lời, `session_id` tăng đơn điệu và phát `OP_FLUSH`.
3. Mọi tác vụ STT/LLM/TTS đối chiếu `active_session_id` trước khi tiếp tục xử lý hoặc gửi khung ra ngoài.

---

## 4. Tóm tắt các phân hệ

- **VAD & kết lượt (`webrtc/vad.rs`, `webrtc/turn_taking.rs`, `webrtc/turn_shadow.rs`):** Silero VAD ONNX kết hợp Smart Turn v3.2 CPU (bật mặc định khi có model).
- **STT (`stt/mod.rs`, `stt/parakeet.rs`, `stt/anti_hallucination.rs`):** Parakeet-CTC 0.6B whole-utterance là mặc định tiếng Việt (WER FLEURS-vi đo thật 12,00 %, p50 667 ms theo `wer-fleurs-vi.md`), lùi về Nemotron RNN-T nếu thiếu model.
- **LLM & Chunker (`llm/`, `tts/`):** tái dùng prefix KV-cache, lọc thẻ CoT (`VisibleOutputFilter`) và chia đoạn cho TTS.
- **TTS (`tts/normalizer.rs`, `tts/mod.rs`, `tts/piper.rs`, `tts/audio.rs`):** chuẩn hoá văn bản thuần Rust, chuỗi dự phòng VieNeu (opt-in, 48 kHz) → Piper (22,05 kHz) → Kokoro (24 kHz) và bộ đệm crossfade.

---

## 5. Biểu đồ trình tự lượt thoại & ngắt lời

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Client as Client Audio
    participant Actor as WebRTCActor
    participant VAD as VAD + Smart Turn
    participant STT as Parakeet STT
    participant LLM as LLM Engine
    participant TTS as TTS Engine
    participant Out as Audio Player

    User->>Client: Nói câu hỏi tiếng Việt
    Client->>Actor: OP_MIC_IN (16kHz PCM)
    Actor->>VAD: GTCRN + Silero VAD
    VAD-->>Actor: VadEvent::SpeechStart
    Note over Actor: Session Epoch = 1

    User->>Client: Dừng nói
    Client->>Actor: OP_MIC_IN (Silence)
    VAD-->>Actor: VadEvent::SpeechEnd
    Actor->>STT: feed_audio(pcm_data, is_last=true)
    STT-->>Actor: Văn bản đã nhận dạng

    Actor->>LLM: stream_completion(prompt, epoch=1)
    LLM-->>Actor: Luồng token (sau VisibleOutputFilter & Chunker)

    Actor->>TTS: synthesize(chunk_1, epoch=1)
    TTS-->>Out: PCM Audio Chunk 1
    Out->>Client: OP_SPEAKER_OUT
    Client->>User: Phát âm thanh

    opt Barge-In Interruption Occurs
        User->>Client: Ngắt lời
        Client->>Actor: OP_MIC_IN (Speech)
        VAD-->>Actor: VadEvent::SpeechStart
        Note over Actor: Session Epoch = 2
        Actor->>Out: TtsAudioPlayer::stop()
        Actor->>Client: OP_FLUSH (seq_id = 2)
        Actor-->>LLM: abort() Task
        Actor-->>TTS: abort() Task
        Client->>User: Dừng phát
    end
```
