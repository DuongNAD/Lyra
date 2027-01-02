#![cfg(unix)]
//! Kiểm thử KA87 (N89 phần 3): `WpctlVolumeExecutor` chỉ chỉnh âm lượng khi
//! sink mặc định là ReSpeaker XVF3800 (dùng chung `health::is_xvf3800_sink` và
//! `health::parse_wpctl_inspect_value`). Chạy `wpctl` giả qua `PATH` trong tiến
//! trình con riêng biệt để giữ `#![forbid(unsafe_code)]` và an toàn khi chạy song song.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

use liva_cup_bridge::offline_command::VolumeCommand;
use liva_cup_bridge::{VolumeExecutor, WpctlVolumeExecutor};

fn write_fake_wpctl(dir: &Path, inspect_body: &str, log_path: &Path) {
    let script_path = dir.join("wpctl");
    let script = format!(
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1\" = \"inspect\" ]; then\n{}\nfi\nexit 0\n",
        log_path.display(),
        inspect_body
    );
    fs::write(&script_path, script).expect("ghi wpctl giả");
    let mut perms = fs::metadata(&script_path).expect("metadata").permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).expect("chmod 755 wpctl giả");
}

fn run_child_volume_cmd(fake_bin: &Path) -> (Option<i32>, String) {
    let exe = std::env::current_exe().expect("current_exe");
    let out = Command::new(exe)
        .args(["--exact", "ka87_child_exec_volume", "--nocapture"])
        .env("KA87_CHILD_MODE", "1")
        .env("PATH", fake_bin)
        .output()
        .expect("chạy tiến trình con KA87");
    (
        out.status.code(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    )
}

#[test]
fn ka87_child_exec_volume() {
    if std::env::var_os("KA87_CHILD_MODE").is_none() {
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let res = rt.block_on(async {
        tokio::time::timeout(
            std::time::Duration::from_secs(6),
            WpctlVolumeExecutor.execute(VolumeCommand::SetPercent(40)),
        )
        .await
    });
    match res {
        Ok(Ok(msg)) => {
            eprintln!("OK: {msg}");
        }
        Ok(Err(err)) => {
            eprintln!("ERR: {err}");
            std::process::exit(42);
        }
        Err(_) => {
            eprintln!("ERR: outer test guard timed out waiting for wpctl");
            std::process::exit(43);
        }
    }
}

#[test]
fn ka87_allows_xvf3800_and_blocks_hdmi_or_probe_error() {
    let tmp = tempfile::tempdir().expect("tempdir");

    // Ca 1: sink mặc định là ReSpeaker XVF3800 -> gọi inspect rồi set-volume thành công
    let dir_xvf = tmp.path().join("xvf");
    fs::create_dir_all(&dir_xvf).unwrap();
    let log_xvf = tmp.path().join("xvf.log");
    write_fake_wpctl(
        &dir_xvf,
        r#"printf '  * node.name = "alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo"\n'; exit 0"#,
        &log_xvf,
    );
    let (code1, stderr1) = run_child_volume_cmd(&dir_xvf);
    assert_eq!(code1, Some(0), "Ca 1 XVF3800 phải thành công: {stderr1}");
    let calls1 = fs::read_to_string(&log_xvf).unwrap_or_default();
    assert!(
        calls1.contains("inspect @DEFAULT_AUDIO_SINK@"),
        "Ca 1 phải dò sink trước: {calls1}"
    );
    assert!(
        calls1.contains("set-volume -l 1.0 @DEFAULT_AUDIO_SINK@ 40%"),
        "Ca 1 phải gọi set-volume khi sink đúng XVF3800: {calls1}"
    );

    // Ca 2: sink mặc định là HDMI -> từ chối, KHÔNG gọi set-volume
    let dir_hdmi = tmp.path().join("hdmi");
    fs::create_dir_all(&dir_hdmi).unwrap();
    let log_hdmi = tmp.path().join("hdmi.log");
    write_fake_wpctl(
        &dir_hdmi,
        r#"printf '  * node.name = "alsa_output.platform-107c701400.hdmi.hdmi-stereo"\n'; exit 0"#,
        &log_hdmi,
    );
    let (code2, stderr2) = run_child_volume_cmd(&dir_hdmi);
    assert_eq!(code2, Some(42), "Ca 2 HDMI phải bị từ chối: {stderr2}");
    assert!(
        stderr2.contains("XVF3800"),
        "Ca 2 lỗi phải nêu rõ XVF3800: {stderr2}"
    );
    let calls2 = fs::read_to_string(&log_hdmi).unwrap_or_default();
    assert!(
        calls2.contains("inspect @DEFAULT_AUDIO_SINK@"),
        "Ca 2 phải dò sink trước: {calls2}"
    );
    assert!(
        !calls2.contains("set-volume") && !calls2.contains("set-mute"),
        "Ca 2 tuyệt đối KHÔNG được chỉnh âm lượng HDMI: {calls2}"
    );

    // Ca 3: wpctl inspect lỗi -> từ chối, KHÔNG gọi set-volume
    let dir_err = tmp.path().join("err");
    fs::create_dir_all(&dir_err).unwrap();
    let log_err = tmp.path().join("err.log");
    write_fake_wpctl(&dir_err, "exit 1", &log_err);
    let (code3, stderr3) = run_child_volume_cmd(&dir_err);
    assert_eq!(code3, Some(42), "Ca 3 dò lỗi phải bị từ chối: {stderr3}");
    assert!(
        stderr3.contains("không dò được"),
        "Ca 3 lỗi phải nêu rõ không dò được sink: {stderr3}"
    );
    let calls3 = fs::read_to_string(&log_err).unwrap_or_default();
    assert!(
        calls3.contains("inspect @DEFAULT_AUDIO_SINK@"),
        "Ca 3 phải dò sink trước: {calls3}"
    );
    assert!(
        !calls3.contains("set-volume") && !calls3.contains("set-mute"),
        "Ca 3 tuyệt đối KHÔNG được chỉnh âm lượng khi dò lỗi: {calls3}"
    );
}

#[test]
fn c4_wpctl_inspect_and_set_volume_time_out_instead_of_hanging() {
    let tmp = tempfile::tempdir().expect("tempdir");

    // Ca 4: wpctl inspect treo -> quá hạn ~3s (AUDIO_PROBE_CMD_TIMEOUT), không gọi set-volume.
    let dir_hang_inspect = tmp.path().join("hang_inspect");
    fs::create_dir_all(&dir_hang_inspect).unwrap();
    let log_inspect = tmp.path().join("hang_inspect.log");
    let script_inspect = dir_hang_inspect.join("wpctl");
    fs::write(
        &script_inspect,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1\" = \"inspect\" ]; then\n  exec /bin/sleep 30\nfi\nexit 0\n",
            log_inspect.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&script_inspect, fs::Permissions::from_mode(0o755)).unwrap();

    let t0 = std::time::Instant::now();
    let (code4, stderr4) = run_child_volume_cmd(&dir_hang_inspect);
    assert_eq!(
        code4,
        Some(42),
        "Ca 4 inspect treo phải tự quá hạn (không treo chờ guard ngoài): {stderr4}"
    );
    assert!(
        stderr4.contains("quá hạn"),
        "Ca 4 lỗi phải nêu quá hạn: {stderr4}"
    );
    assert!(t0.elapsed() < std::time::Duration::from_secs(5));
    let calls4 = fs::read_to_string(&log_inspect).unwrap_or_default();
    assert!(
        !calls4.contains("set-volume"),
        "inspect quá hạn không được gọi set-volume"
    );

    // Ca 5: inspect xong nhanh nhưng set-volume treo -> quá hạn ~3s.
    let dir_hang_set = tmp.path().join("hang_set");
    fs::create_dir_all(&dir_hang_set).unwrap();
    let log_set = tmp.path().join("hang_set.log");
    let script_set = dir_hang_set.join("wpctl");
    fs::write(
        &script_set,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1\" = \"inspect\" ]; then\n  printf '  * node.name = \"alsa_output.usb-Seeed_Studio_reSpeaker_XVF3800-00.analog-stereo\"\\n'\n  exit 0\nfi\nexec /bin/sleep 30\n",
            log_set.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&script_set, fs::Permissions::from_mode(0o755)).unwrap();

    let t1 = std::time::Instant::now();
    let (code5, stderr5) = run_child_volume_cmd(&dir_hang_set);
    assert_eq!(
        code5,
        Some(42),
        "Ca 5 set-volume treo phải tự quá hạn (không treo chờ guard ngoài): {stderr5}"
    );
    assert!(
        stderr5.contains("quá hạn"),
        "Ca 5 lỗi phải nêu quá hạn: {stderr5}"
    );
    assert!(t1.elapsed() < std::time::Duration::from_secs(5));
}
