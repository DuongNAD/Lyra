//! Loa mở theo nhu cầu: chỉ giữ thiết bị âm thanh trong lúc có tiếng để phát.
//!
//! # Vì sao không mở một lần rồi giữ suốt đời tiến trình
//!
//! `rodio::OutputStream` kéo mẫu liên tục, kể cả khi hàng đợi rỗng (nó phát
//! khoảng lặng). Hệ điều hành vì thế coi loa là đang bận chừng nào LIVA còn chạy.
//! Đo trên macOS 27.3 ngày 22/12/2026: loa trong bận thì "Hey Siri" chuyển sang
//! chế độ nghe khác, và 32/32 lần nghe thấy câu gọi trong chế độ đó đều bị từ
//! chối; thoát LIVA thì Siri rời chế độ đó sau một giây và nhận lại câu gọi. Giữ
//! loa cũng chặn máy tự ngủ (`PreventUserIdleSystemSleep` của `coreaudiod`).
//!
//! # Cách làm
//!
//! `rodio::Sink::new_idle` tách hàng đợi khỏi thiết bị. Hàng đợi sống suốt đời
//! [`super::audio::TtsAudioPlayer`]; một luồng riêng mở thiết bị khi được đánh
//! thức, và đóng lại sau [`IDLE_CLOSE`] không còn tiếng nào. Luồng riêng còn vì
//! `OutputStream` không `Send`.

use rodio::queue::SourcesQueueOutput;
use rodio::{OutputStream, OutputStreamHandle, Sink, Source, StreamError};
use std::any::Any;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Im lặng bao lâu thì trả loa. Đủ dài để không đóng/mở giữa hai câu của cùng
/// một lượt trả lời, đủ ngắn để không chiếm loa sau khi nói xong.
const IDLE_CLOSE: Duration = Duration::from_secs(5);
/// Nhịp kiểm tra hàng đợi. Chỉ chạy khi loa đang mở; loa đóng thì luồng ngủ hẳn.
const IDLE_POLL: Duration = Duration::from_millis(250);

/// Đầu ra của hàng đợi, dùng lại được qua nhiều lần mở thiết bị.
#[derive(Clone)]
pub(super) struct SharedQueue(Arc<Mutex<SourcesQueueOutput<f32>>>);

impl SharedQueue {
    fn lock(&self) -> MutexGuard<'_, SourcesQueueOutput<f32>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Bỏ mọi tiếng đang chờ khi không có thiết bị nào kéo chúng ra.
    ///
    /// Bắt buộc: `Sink::append` sau `Sink::stop` chờ hàng đợi cạn. Để tiếng nằm
    /// lại thì lần nói kế tiếp treo vĩnh viễn trong lúc giữ khoá của player.
    fn drain(&self, sink: &Sink) {
        let mut queue = self.lock();
        while !sink.empty() {
            if queue.next().is_none() {
                break;
            }
        }
    }
}

impl Iterator for SharedQueue {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        self.lock().next()
    }
}

impl Source for SharedQueue {
    fn current_frame_len(&self) -> Option<usize> {
        self.lock().current_frame_len()
    }

    fn channels(&self) -> u16 {
        self.lock().channels()
    }

    fn sample_rate(&self) -> u32 {
        self.lock().sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        None
    }
}

#[cfg(not(target_os = "macos"))]
fn open_default_output() -> Result<(OutputStream, OutputStreamHandle), StreamError> {
    OutputStream::try_default()
}

/// `OutputStream::try_default` chuyển sang loa khác khi loa mặc định lỗi. Trên macOS cpal không
/// đóng được luồng mở theo tên thiết bị (xem `webrtc::mic_capture::RunningStream`), nên làm vậy
/// là giữ loa tới khi thoát app. Báo lỗi thì câu này bị bỏ và lần nói sau thử lại.
#[cfg(target_os = "macos")]
fn open_default_output() -> Result<(OutputStream, OutputStreamHandle), StreamError> {
    use rodio::cpal::traits::HostTrait;
    let device = rodio::cpal::default_host()
        .default_output_device()
        .ok_or(StreamError::NoDevice)?;
    OutputStream::try_from_device(&device)
}

/// Tay nắm phía player. Bản cuối cùng bị drop thì luồng loa tự thoát.
pub(super) struct OnDemandOutput {
    wake: Sender<()>,
    queue: SharedQueue,
}

impl OnDemandOutput {
    /// Loa mặc định của hệ điều hành. Không mở gì cho tới khi có tiếng cần phát.
    pub(super) fn system_default() -> (Arc<Sink>, Arc<Self>) {
        Self::spawn(IDLE_CLOSE, IDLE_POLL, |queue| {
            let (stream, handle) = open_default_output().map_err(|e| e.to_string())?;
            handle.play_raw(queue).map_err(|e| e.to_string())?;
            Ok(Box::new(stream) as Box<dyn Any>)
        })
    }

    pub(super) fn spawn<F>(
        idle_close: Duration,
        idle_poll: Duration,
        open: F,
    ) -> (Arc<Sink>, Arc<Self>)
    where
        F: FnMut(SharedQueue) -> Result<Box<dyn Any>, String> + Send + 'static,
    {
        let (sink, output) = Sink::new_idle();
        let sink = Arc::new(sink);
        let queue = SharedQueue(Arc::new(Mutex::new(output)));
        let (wake, wake_rx) = channel();

        let worker_sink = Arc::clone(&sink);
        let worker_queue = queue.clone();
        // Không dựng được luồng ⇒ `wake_rx` bị drop, và `notify` tự dọn hàng đợi.
        if let Err(e) = std::thread::Builder::new()
            .name("liva-speaker".into())
            .spawn(move || {
                run(
                    wake_rx,
                    worker_sink,
                    worker_queue,
                    open,
                    idle_close,
                    idle_poll,
                )
            })
        {
            tracing::error!("Không dựng được luồng loa: {e}. LIVA sẽ không phát tiếng.");
        }
        (sink, Arc::new(Self { wake, queue }))
    }

    /// Gọi SAU khi đã xếp tiếng vào `sink`.
    pub(super) fn notify(&self, sink: &Sink) {
        if self.wake.send(()).is_err() {
            self.queue.drain(sink);
        }
    }
}

fn run<F>(
    wake: Receiver<()>,
    sink: Arc<Sink>,
    queue: SharedQueue,
    mut open: F,
    idle_close: Duration,
    idle_poll: Duration,
) where
    F: FnMut(SharedQueue) -> Result<Box<dyn Any>, String>,
{
    while wake.recv().is_ok() {
        // Lời đánh thức còn sót của tiếng đã phát xong hoặc đã bị bỏ.
        if sink.empty() {
            continue;
        }
        let stream = match open(queue.clone()) {
            Ok(stream) => stream,
            // KHÔNG chí mạng: chat, bộ nhớ, vision vẫn chạy. Lần nói sau sẽ thử
            // lại, nên cắm loa vào sau là có tiếng mà không cần khởi động lại.
            Err(e) => {
                tracing::error!("Không mở được thiết bị âm thanh: {e}. Bỏ câu đang chờ phát.");
                queue.drain(&sink);
                continue;
            }
        };

        let mut last_active = Instant::now();
        loop {
            match wake.recv_timeout(idle_poll) {
                Ok(()) => last_active = Instant::now(),
                Err(RecvTimeoutError::Timeout) if !sink.empty() => last_active = Instant::now(),
                Err(RecvTimeoutError::Timeout) if last_active.elapsed() >= idle_close => break,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        // Tiếng được xếp đúng lúc này không mất: nó nằm trong hàng đợi, và lời
        // đánh thức đi kèm khiến vòng ngoài mở lại loa ngay.
        drop(stream);
    }
}

#[cfg(test)]
mod tests {
    use super::super::audio::TtsAudioPlayer;
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const IDLE: Duration = Duration::from_millis(80);
    const POLL: Duration = Duration::from_millis(5);

    #[derive(Default)]
    struct FakeSpeaker {
        opened: AtomicUsize,
        closed: AtomicUsize,
        /// Số mẫu khác 0 "loa" đã nhận.
        heard: AtomicUsize,
        broken: AtomicBool,
    }

    /// Thay cho `OutputStream`: một luồng kéo mẫu, dừng khi bị drop.
    struct FakeStream {
        speaker: Arc<FakeSpeaker>,
        running: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for FakeStream {
        fn drop(&mut self) {
            self.running.store(false, Ordering::SeqCst);
            self.thread.take().unwrap().join().unwrap();
            self.speaker.closed.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn player() -> (TtsAudioPlayer, Arc<FakeSpeaker>) {
        let speaker = Arc::new(FakeSpeaker::default());
        let s = Arc::clone(&speaker);
        let (sink, output) = OnDemandOutput::spawn(IDLE, POLL, move |mut queue| {
            s.opened.fetch_add(1, Ordering::SeqCst);
            if s.broken.load(Ordering::SeqCst) {
                return Err("khong co loa".into());
            }
            let running = Arc::new(AtomicBool::new(true));
            let (r, heard) = (Arc::clone(&running), Arc::clone(&s));
            let thread = std::thread::spawn(move || {
                while r.load(Ordering::SeqCst) {
                    for _ in 0..512 {
                        if queue.next().is_some_and(|v| v != 0.0) {
                            heard.heard.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
            });
            Ok(Box::new(FakeStream {
                speaker: Arc::clone(&s),
                running,
                thread: Some(thread),
            }) as Box<dyn Any>)
        });
        (TtsAudioPlayer::with_output(sink, output), speaker)
    }

    fn wait_until(what: &str, cond: impl Fn() -> bool) {
        let start = Instant::now();
        while !cond() {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "quá hạn chờ: {what}"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn count(n: &AtomicUsize) -> usize {
        n.load(Ordering::SeqCst)
    }

    #[test]
    fn khong_mo_loa_khi_chua_co_tieng() {
        let (player, speaker) = player();
        std::thread::sleep(IDLE * 2);
        assert_eq!(
            count(&speaker.opened),
            0,
            "dựng player không được chiếm loa"
        );
        assert!(player.is_empty());
    }

    #[test]
    fn nha_loa_sau_khi_noi_xong_roi_mo_lai_va_phat_du_mau() {
        let (player, speaker) = player();
        player.play(vec![0.5; 2400]);
        wait_until("loa đóng lần 1", || count(&speaker.closed) == 1);
        assert_eq!(count(&speaker.heard), 2400);

        player.play(vec![0.5; 1200]);
        wait_until("loa đóng lần 2", || count(&speaker.closed) == 2);
        assert_eq!(count(&speaker.heard), 3600);
        assert_eq!(count(&speaker.opened), 2);
    }

    #[test]
    fn cac_cau_lien_nhau_dung_chung_mot_lan_mo() {
        let (player, speaker) = player();
        for _ in 0..4 {
            player.play(vec![0.5; 480]);
            std::thread::sleep(IDLE / 8);
        }
        wait_until("loa đóng", || count(&speaker.closed) == 1);
        assert_eq!(count(&speaker.opened), 1);
        assert_eq!(count(&speaker.heard), 4 * 480);
    }

    #[test]
    fn tieng_dai_hon_thoi_gian_cho_khong_bi_cat() {
        let (player, speaker) = player();
        // Loa giả nuốt tối đa 512 mẫu mỗi ms ⇒ ít nhất ~195 ms, dài hơn IDLE.
        player.play(vec![0.5; 100_000]);
        wait_until("loa đóng", || count(&speaker.closed) == 1);
        assert_eq!(count(&speaker.heard), 100_000);
        assert_eq!(count(&speaker.opened), 1);
    }

    /// Không có loa rồi `stop` rồi nói tiếp: `Sink::append` chờ hàng đợi cạn, nên
    /// thiếu `drain` là treo vĩnh viễn. Cắm loa vào thì phải nói lại được.
    #[tokio::test(flavor = "multi_thread")]
    async fn mat_loa_khong_treo_va_tu_hoi_khi_co_loa_lai() {
        let (player, speaker) = player();
        speaker.broken.store(true, Ordering::SeqCst);
        player.play(vec![0.5; 2400]);
        player.stop().await;
        let p = player.clone();
        let second = tokio::task::spawn_blocking(move || p.play(vec![0.5; 2400]));
        tokio::time::timeout(Duration::from_secs(5), second)
            .await
            .expect("play sau stop bị treo khi không có loa")
            .unwrap();
        wait_until("bỏ câu chờ", || player.is_empty());
        assert_eq!(count(&speaker.heard), 0);

        speaker.broken.store(false, Ordering::SeqCst);
        // Chờ fade-out của `stop` xong hẳn để nó không dừng câu mới.
        tokio::time::sleep(Duration::from_millis(50)).await;
        player.play(vec![0.5; 1200]);
        wait_until("phát lại được", || count(&speaker.heard) == 1200);
    }

    #[test]
    fn drop_player_thi_dong_loa() {
        let (player, speaker) = player();
        player.play(vec![0.5; 240]);
        wait_until("loa mở", || count(&speaker.opened) == 1);
        drop(player);
        wait_until("loa đóng", || count(&speaker.closed) == 1);
    }
}
