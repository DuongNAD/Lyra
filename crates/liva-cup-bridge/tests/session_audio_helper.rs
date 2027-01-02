#![cfg(unix)]
#![forbid(unsafe_code)]
//! Kiểm thử N89 phần 2: bridge hệ thống chuyển âm lượng và dò thiết bị mặc định sang helper trong
//! phiên người dùng qua Unix socket có kiểu. Helper chạy trong tiến trình test với `wpctl` giả
//! (đường dẫn truyền thẳng, không đụng `PATH`), nên chạy song song được.

use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener as StdUnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use liva_cup_bridge::VolumeExecutor;
use liva_cup_bridge::health::AudioProbe;
use liva_cup_bridge::offline_command::VolumeCommand;
use liva_cup_bridge::session_audio::{
    HelperConfig, Op, Role, SessionAudioProbe, SessionAudioVolumeExecutor, request_blocking,
    run_helper,
};
use tokio::sync::oneshot;

const XVF_SINK: &str = "alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo";
const XVF_SRC: &str = "alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo";
const HDMI_SINK: &str = "alsa_output.platform-107c701400.hdmi.hdmi-stereo";

fn write_fake_wpctl(dir: &Path, sink: &str, source: &str, log: &Path) -> PathBuf {
    let path = dir.join("wpctl");
    let script = format!(
        r#"#!/bin/sh
printf '%s\n' "$*" >> '{log}'
if [ "$1" = "inspect" ]; then
  case "$2" in
    @DEFAULT_AUDIO_SINK@) printf '  * node.name = "{sink}"\n  node.description = "Loa thử"\n';;
    @DEFAULT_AUDIO_SOURCE@) printf '  * node.name = "{source}"\n  node.description = "Mic thử"\n';;
    *) exit 1;;
  esac
fi
exit 0
"#,
        log = log.display()
    );
    fs::write(&path, script).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

struct Helper {
    socket: PathBuf,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Helper {
    async fn start(dir: &Path, wpctl: PathBuf, allowed_uid: u32) -> Self {
        let socket = dir.join("audio.sock");
        let mut cfg = HelperConfig::new(&socket, allowed_uid);
        cfg.wpctl_bin = wpctl;
        cfg.pactl_bin = dir.join("không-có-pactl");
        let (tx, rx) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            run_helper(cfg, async {
                let _ = rx.await;
            })
            .await
            .expect("helper");
        });
        for _ in 0..200 {
            if socket.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(socket.exists(), "helper phải tạo socket");
        Self {
            socket,
            stop: Some(tx),
            task,
        }
    }

    async fn stop(mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        let _ = self.task.await;
    }
}

fn my_uid(dir: &Path) -> u32 {
    fs::metadata(dir).unwrap().uid()
}

fn raw_exchange(socket: &Path, line: &str) -> String {
    let mut s = UnixStream::connect(socket).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    s.write_all(line.as_bytes()).unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn helper_absent_reports_clear_error_fast() {
    let tmp = tempfile::tempdir().unwrap();
    let sock = tmp.path().join("khong-co.sock");
    let exec = SessionAudioVolumeExecutor::new(&sock);
    let t0 = Instant::now();
    let err = exec
        .execute(VolumeCommand::SetPercent(40))
        .await
        .unwrap_err();
    assert!(
        t0.elapsed() < Duration::from_secs(1),
        "không được treo: {:?}",
        t0.elapsed()
    );
    assert!(err.contains("không chạy"), "{err}");
    assert!(err.contains("liva-cup-audio"), "{err}");

    // Socket còn sót nhưng không ai nghe (helper vừa chết) cũng phải ra lỗi rõ như vậy.
    drop(StdUnixListener::bind(&sock).unwrap());
    let err = exec.execute(VolumeCommand::Delta(10)).await.unwrap_err();
    assert!(err.contains("không chạy"), "{err}");

    let probe = SessionAudioProbe::new(&sock);
    let (dev, sink, src) = tokio::task::spawn_blocking(move || {
        (
            probe.default_audio_device(),
            probe.default_sink_node_name(),
            probe.default_source_node_name(),
        )
    })
    .await
    .unwrap();
    assert!(
        dev.contains("không chạy"),
        "health phải nêu đúng nguyên nhân: {dev}"
    );
    assert!(!dev.contains("chưa có PipeWire đang chạy"), "{dev}");
    assert_eq!((sink, src), (None, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn hung_helper_times_out_instead_of_hanging() {
    let tmp = tempfile::tempdir().unwrap();
    let sock = tmp.path().join("treo.sock");
    let listener = StdUnixListener::bind(&sock).unwrap();
    let hold = std::thread::spawn(move || {
        // Nhận kết nối rồi im lặng, giữ mở tới khi test xong.
        let conn = listener.accept();
        std::thread::sleep(Duration::from_secs(3));
        drop(conn);
    });
    let exec = SessionAudioVolumeExecutor::new(&sock).with_timeout(Duration::from_millis(300));
    let t0 = Instant::now();
    let err = exec
        .execute(VolumeCommand::SetOutputMute(true))
        .await
        .unwrap_err();
    let el = t0.elapsed();
    assert!(el < Duration::from_millis(1500), "quá lâu: {el:?}");
    assert!(err.contains("không trả lời"), "{err}");

    // Bộ dò (ba lần dò liên tiếp của --health) chỉ chờ hạn MỘT lần khi helper treo.
    let probe = SessionAudioProbe::new(&sock).with_timeout(Duration::from_millis(300));
    let t1 = Instant::now();
    let (a, b, c) = tokio::task::spawn_blocking(move || {
        (
            probe.default_audio_device(),
            probe.default_sink_node_name(),
            probe.default_source_node_name(),
        )
    })
    .await
    .unwrap();
    assert!(
        t1.elapsed() < Duration::from_millis(1200),
        "{:?}",
        t1.elapsed()
    );
    assert!(a.contains("không trả lời"), "{a}");
    assert_eq!((b, c), (None, None));
    drop(hold);
}

#[tokio::test(flavor = "multi_thread")]
async fn volume_goes_through_guard_with_right_argv() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("calls.log");
    let wpctl = write_fake_wpctl(tmp.path(), XVF_SINK, XVF_SRC, &log);
    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path())).await;
    assert_eq!(
        fs::metadata(&helper.socket).unwrap().permissions().mode() & 0o777,
        0o660
    );
    let exec = SessionAudioVolumeExecutor::new(&helper.socket);

    let msg = exec.execute(VolumeCommand::SetPercent(40)).await.unwrap();
    assert!(msg.contains("40%"), "{msg}");
    exec.execute(VolumeCommand::Delta(-15)).await.unwrap();
    exec.execute(VolumeCommand::SetOutputMute(true))
        .await
        .unwrap();
    let calls = fs::read_to_string(&log).unwrap();
    assert!(calls.contains("inspect @DEFAULT_AUDIO_SINK@"), "{calls}");
    assert!(
        calls.contains("set-volume -l 1.0 @DEFAULT_AUDIO_SINK@ 40%"),
        "{calls}"
    );
    assert!(
        calls.contains("set-volume -l 1.0 @DEFAULT_AUDIO_SINK@ 15%-"),
        "{calls}"
    );
    assert!(calls.contains("set-mute @DEFAULT_AUDIO_SINK@ 1"), "{calls}");
    helper.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn non_xvf_sink_is_refused_with_real_sink_name_and_no_set() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("calls.log");
    let wpctl = write_fake_wpctl(tmp.path(), HDMI_SINK, XVF_SRC, &log);
    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path())).await;
    let exec = SessionAudioVolumeExecutor::new(&helper.socket);
    let err = exec
        .execute(VolumeCommand::SetPercent(40))
        .await
        .unwrap_err();
    assert!(err.contains("XVF3800"), "{err}");
    assert!(err.contains(HDMI_SINK), "phải nêu tên sink thật: {err}");
    let calls = fs::read_to_string(&log).unwrap();
    assert!(
        !calls.contains("set-volume") && !calls.contains("set-mute"),
        "{calls}"
    );
    helper.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn probe_reports_real_default_names() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("calls.log");
    let wpctl = write_fake_wpctl(tmp.path(), XVF_SINK, XVF_SRC, &log);
    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path())).await;
    let probe = SessionAudioProbe::new(&helper.socket);
    let (dev, sink, src) = tokio::task::spawn_blocking(move || {
        (
            probe.default_audio_device(),
            probe.default_sink_node_name(),
            probe.default_source_node_name(),
        )
    })
    .await
    .unwrap();
    assert_eq!(dev, format!("Loa thử ({XVF_SINK})"));
    assert_eq!(sink.as_deref(), Some(XVF_SINK));
    assert_eq!(src.as_deref(), Some(XVF_SRC));
    helper.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn invalid_requests_are_rejected_and_never_reach_wpctl() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("calls.log");
    let wpctl = write_fake_wpctl(tmp.path(), XVF_SINK, XVF_SRC, &log);
    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path())).await;
    let sock = helper.socket.clone();
    let replies = tokio::task::spawn_blocking(move || {
        [
            r#"{"v":1,"op":"shell","cmd":"id"}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"set_percent","value":250}}"#,
            r#"{"v":1,"op":"volume","cmd":{"kind":"delta","value":-120}}"#,
            r#"{"v":9,"op":"ping"}"#,
            "rác không phải json",
        ]
        .map(|l| raw_exchange(&sock, &format!("{l}\n")))
    })
    .await
    .unwrap();
    for r in &replies {
        assert!(r.contains(r#""ok":false"#), "phải từ chối: {r}");
    }
    // Dòng quá dài và không có xuống dòng.
    let sock = helper.socket.clone();
    let long = tokio::task::spawn_blocking(move || raw_exchange(&sock, &"a".repeat(6000)))
        .await
        .unwrap();
    assert!(long.contains(r#""ok":false"#), "{long}");
    assert!(
        !log.exists() || fs::read_to_string(&log).unwrap().is_empty(),
        "yêu cầu sai không được chạm wpctl"
    );
    // Ping hợp lệ vẫn chạy sau chuỗi yêu cầu sai.
    let sock = helper.socket.clone();
    let ok = tokio::task::spawn_blocking(move || {
        request_blocking(&sock, &Op::Ping, Duration::from_secs(2))
    })
    .await
    .unwrap();
    assert!(ok.is_ok(), "{ok:?}");
    helper.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn peer_with_other_uid_is_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("calls.log");
    let wpctl = write_fake_wpctl(tmp.path(), XVF_SINK, XVF_SRC, &log);
    // Cho phép một uid KHÁC uid của tiến trình test: kết nối của test phải bị từ chối.
    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path()).wrapping_add(1)).await;
    let sock = helper.socket.clone();
    let res = tokio::task::spawn_blocking(move || {
        request_blocking(
            &sock,
            &Op::InspectDefault { role: Role::Sink },
            Duration::from_secs(2),
        )
    })
    .await
    .unwrap();
    let err = res.unwrap_err().to_string();
    assert!(err.contains("uid"), "{err}");
    assert!(!log.exists(), "uid lạ không được kích hoạt wpctl");
    helper.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn c4_hanging_wpctl_times_out_within_helper_cmd_timeout() {
    let tmp = tempfile::tempdir().unwrap();
    let wpctl = tmp.path().join("wpctl");
    fs::write(&wpctl, "#!/bin/sh\nexec /bin/sleep 30\n").unwrap();
    fs::set_permissions(&wpctl, fs::Permissions::from_mode(0o755)).unwrap();

    let helper = Helper::start(tmp.path(), wpctl, my_uid(tmp.path())).await;
    let exec = SessionAudioVolumeExecutor::new(&helper.socket);
    let t0 = Instant::now();
    let err = exec
        .execute(VolumeCommand::SetPercent(40))
        .await
        .unwrap_err();
    let elapsed = t0.elapsed();
    assert!(err.contains("quá hạn"), "lỗi phải báo quá hạn: {err}");
    assert!(
        elapsed < Duration::from_millis(2600),
        "mỗi lệnh wpctl trong helper phải cắt ở HELPER_CMD_TIMEOUT (1.5s), không chờ 3.7s (đo {elapsed:?})"
    );
    // Sau timeout helper vẫn phục vụ ping bình thường.
    let sock = helper.socket.clone();
    let ping = tokio::task::spawn_blocking(move || {
        request_blocking(&sock, &Op::Ping, Duration::from_secs(2))
    })
    .await
    .unwrap();
    assert!(ping.is_ok(), "helper phải còn sống sau timeout: {ping:?}");
    helper.stop().await;
}
