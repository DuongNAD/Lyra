//! Test ngẫu nhiên có hạt giống cố định (deterministic seeded fuzzing) cho các bộ phân tích
//! đầu vào quan trọng của `liva-cup-bridge` (C9).
//!
//! Dùng `rand::rngs::StdRng` có sẵn trong workspace (không thêm dependency).
//! Mọi thông báo lỗi đều in kèm `seed=` để tái lập chính xác ca hỏng.
#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::fs;
use std::net::Ipv4Addr;

use liva_body_link::{FrameType, HEADER_BYTES, PROTOCOL_VERSION_MAJOR};
use liva_cup_bridge::discovery::{is_allowed_lan_ipv4, parse_ip_addr_output, parse_proc_net_arp};
use liva_cup_bridge::offline_command::{
    MAX_TIMER_SECS, MAX_VOLUME_PERCENT, MIN_TIMER_SECS, OfflineCommand, TimerCommand,
    VolumeCommand, parse_offline_command,
};
use liva_cup_bridge::protocol::{
    MAX_WS_BINARY_FRAME_BYTES, is_allowed_liva_to_web, is_allowed_web_to_liva, validate_relay_frame,
};
use liva_cup_bridge::static_files::StaticWebDir;
use rand::rngs::StdRng;
use rand::{Rng, RngCore, SeedableRng};

const FUZZ_SEED: u64 = 0x4C59_5241_4355_5009;

#[test]
fn fuzz_validate_relay_frame_no_panic_and_strict_opcodes() {
    let mut rng = StdRng::seed_from_u64(FUZZ_SEED);

    // 1. Quét vét cạn toàn bộ 256 mã opcode (0x00..=0xFF) theo cả 2 chiều.
    for opcode in 0u8..=u8::MAX {
        let mut raw = vec![0u8; HEADER_BYTES];
        raw[0] = PROTOCOL_VERSION_MAJOR;
        raw[1] = opcode;
        // flags = 0 (raw[2..4] = 0), seq = 1, payload_len = 0.
        raw[4..8].copy_from_slice(&1u32.to_be_bytes());
        raw[8..12].copy_from_slice(&0u32.to_be_bytes());

        for web_to_liva in [true, false] {
            let res = validate_relay_frame(&raw, web_to_liva);
            match FrameType::try_from(opcode) {
                Err(_) => assert!(
                    res.is_err(),
                    "seed={FUZZ_SEED:#018x} opcode={opcode:#04x} web_to_liva={web_to_liva}: opcode lạ không được phép qua"
                ),
                Ok(ft) => {
                    let allowed = if web_to_liva {
                        is_allowed_web_to_liva(ft)
                    } else {
                        is_allowed_liva_to_web(ft)
                    };
                    if let Ok(got) = res {
                        assert!(
                            allowed && got == ft,
                            "seed={FUZZ_SEED:#018x} opcode={opcode:#04x} web_to_liva={web_to_liva}: nhận sai opcode {got:?}"
                        );
                    }
                }
            }
        }
    }

    // 2. 4 000 khung ngẫu nhiên / đột biến header & độ dài.
    for case_idx in 0..4_000usize {
        let len = if rng.gen_bool(0.02) {
            MAX_WS_BINARY_FRAME_BYTES + rng.gen_range(1..=16)
        } else {
            rng.gen_range(0..=1024)
        };
        let mut raw = vec![0u8; len];
        rng.fill(&mut raw[..]);

        // Nửa số ca đặt header gần hợp lệ để đi sâu vào phần kiểm allowlist và payload_len.
        if len >= HEADER_BYTES && rng.gen_bool(0.5) {
            raw[0] = if rng.gen_bool(0.85) {
                PROTOCOL_VERSION_MAJOR
            } else {
                rng.gen_range(0..=5)
            };
            if rng.gen_bool(0.8) {
                raw[2] = 0;
                raw[3] = 0;
            }
            if rng.gen_bool(0.7) {
                let payload_len = (len - HEADER_BYTES) as u32;
                raw[8..12].copy_from_slice(&payload_len.to_be_bytes());
            }
        }

        let web_to_liva = rng.gen_bool(0.5);
        if let Ok(ft) = validate_relay_frame(&raw, web_to_liva) {
            let allowed = if web_to_liva {
                is_allowed_web_to_liva(ft)
            } else {
                is_allowed_liva_to_web(ft)
            };
            assert!(
                raw.len() >= HEADER_BYTES
                    && raw[0] == PROTOCOL_VERSION_MAJOR
                    && raw[1] == ft as u8
                    && allowed,
                "seed={FUZZ_SEED:#018x} case={case_idx} web_to_liva={web_to_liva} len={len}: khung không hợp lệ lại lọt qua ({ft:?})"
            );
        }
    }
}

#[test]
fn fuzz_resolve_safe_path_never_escapes_root() {
    let mut rng = StdRng::seed_from_u64(FUZZ_SEED.wrapping_add(1));

    let tmp = tempfile::tempdir().expect("tempdir");
    let web_dir = tmp.path().join("web");
    let outside_dir = tmp.path().join("outside");
    fs::create_dir_all(web_dir.join("assets")).expect("mkdir assets");
    fs::create_dir_all(web_dir.join("sub")).expect("mkdir sub");
    fs::create_dir_all(&outside_dir).expect("mkdir outside");

    fs::write(web_dir.join("cup.html"), b"<html><head></head></html>").expect("write cup.html");
    fs::write(web_dir.join("assets/app.js"), b"console.log(1);").expect("write app.js");
    fs::write(web_dir.join("sub/nested.txt"), b"ok").expect("write nested.txt");
    let outside_secret = outside_dir.join("secret.txt");
    fs::write(&outside_secret, b"TOP_SECRET").expect("write secret");
    let outside_secret_canon = fs::canonicalize(&outside_secret).expect("canon secret");

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_secret, web_dir.join("link_secret.txt"))
            .expect("symlink secret");
        std::os::unix::fs::symlink(&outside_dir, web_dir.join("link_dir")).expect("symlink dir");
    }

    let web = StaticWebDir::open(&web_dir).expect("open StaticWebDir");
    let tokens = [
        "..",
        ".",
        "/",
        "//",
        "\\",
        "%2e",
        "%2E",
        "%252e",
        "%2f",
        "%2F",
        "%5c",
        "%5C",
        "%00",
        "\0",
        "cup.html",
        "assets",
        "app.js",
        "sub",
        "nested.txt",
        "link_secret.txt",
        "link_dir",
        "secret.txt",
        ".env",
        ".git",
        "?v=1",
        "tệp",
        "%zz",
        "%2",
        "...",
        "..\\",
        "../",
    ];

    for case_idx in 0..3_000usize {
        let parts = rng.gen_range(0..=12);
        let mut path = String::new();
        if rng.gen_bool(0.75) {
            path.push('/');
        }
        for _ in 0..parts {
            if rng.gen_bool(0.1) {
                let b = rng.next_u32();
                path.push('%');
                path.push_str(&format!("{:02x}", b & 0xff));
            } else {
                path.push_str(tokens[rng.gen_range(0..tokens.len())]);
            }
            if rng.gen_bool(0.5) {
                path.push('/');
            }
        }

        if let Ok((resolved, _is_html)) = web.resolve_safe_path(&path) {
            let canon = fs::canonicalize(&resolved).expect("canon resolved");
            assert!(
                resolved.starts_with(web.root())
                    && canon.starts_with(web.root())
                    && canon != outside_secret_canon,
                "seed={FUZZ_SEED:#018x} case={case_idx} path={path:?}: thoát gốc tới {canon:?} (root={:?})",
                web.root()
            );
        }
    }
}

#[test]
fn fuzz_parse_offline_command_unicode_stress() {
    let mut rng = StdRng::seed_from_u64(FUZZ_SEED.wrapping_add(2));
    let fragments = [
        "mấy giờ",
        "bây giờ",
        "tăng âm lượng",
        "giảm âm lượng",
        "đặt âm lượng",
        "đặt hẹn giờ",
        "huỷ hẹn giờ",
        "tắt chuông",
        "còn bao lâu",
        "sáu mươi",
        "hai mốt",
        "rưỡi",
        "nửa tiếng",
        "phút",
        "giây",
        "giờ",
        "%",
        "phần trăm",
        "-5",
        "4.5",
        "999999999999999999999999999999",
        "nhớ",
        "nhỏ",
        "ơi",
        "nhé",
        "ạ",
        " ",
        "\t",
        "\n",
        "\u{0300}",
        "\u{0301}",
        "\u{0303}",
        "\u{0309}",
        "\u{0323}",
        "\u{202e}",
        "\u{200b}",
        "🔊",
        "⏰",
        "ĐẶT",
        "e\u{0301}",
    ];

    let check_cmd = |case_idx: usize, s: &str| {
        if let Some(cmd) = parse_offline_command(s) {
            assert!(
                s.len() <= 512,
                "seed={FUZZ_SEED:#018x} case={case_idx} len={}: chuỗi quá trần 512 byte vẫn khớp lệnh {cmd:?}",
                s.len()
            );
            match cmd {
                OfflineCommand::Volume(VolumeCommand::SetPercent(p)) => assert!(
                    p <= MAX_VOLUME_PERCENT,
                    "seed={FUZZ_SEED:#018x} case={case_idx}: âm lượng vượt biên {p}"
                ),
                OfflineCommand::Timer(TimerCommand::Set { duration_secs }) => assert!(
                    (MIN_TIMER_SECS..=MAX_TIMER_SECS).contains(&duration_secs),
                    "seed={FUZZ_SEED:#018x} case={case_idx}: hẹn giờ vượt biên {duration_secs}"
                ),
                _ => {}
            }
        }
    };

    // 1. 4 000 chuỗi <= 512 byte trộn tiếng Việt, NFD, emoji, BiDi, số lớn và ký tự Unicode ngẫu nhiên.
    for case_idx in 0..4_000usize {
        let target_len = rng.gen_range(0..=512);
        let mut s = String::new();
        while s.len() < target_len {
            if rng.gen_bool(0.7) {
                let frag = fragments[rng.gen_range(0..fragments.len())];
                if s.len() + frag.len() > target_len {
                    break;
                }
                s.push_str(frag);
            } else {
                let ch = random_unicode_char(&mut rng);
                if s.len() + ch.len_utf8() > target_len {
                    break;
                }
                s.push(ch);
            }
        }
        check_cmd(case_idx, &s);
    }

    // 2. 200 chuỗi Unicode rất dài (513..=65 536 byte).
    for case_idx in 0..200usize {
        let target_len = rng.gen_range(513..=65_536);
        let mut s = String::with_capacity(target_len);
        while s.len() < target_len {
            if rng.gen_bool(0.6) {
                s.push_str(fragments[rng.gen_range(0..fragments.len())]);
            } else {
                s.push(random_unicode_char(&mut rng));
            }
        }
        if s.len() <= 512 {
            continue;
        }
        assert!(
            parse_offline_command(&s).is_none(),
            "seed={FUZZ_SEED:#018x} long_case={case_idx} len={}: chuỗi dài phải trả None",
            s.len()
        );
    }
}

fn random_unicode_char(rng: &mut StdRng) -> char {
    loop {
        let code = match rng.gen_range(0..4) {
            0 => rng.gen_range(0u32..=0x007f),
            1 => rng.gen_range(0x00c0u32..=0x036f),
            2 => rng.gen_range(0x1ea0u32..=0x1eff),
            _ => rng.gen_range(0u32..=0x10_ffff),
        };
        if let Some(ch) = char::from_u32(code) {
            return ch;
        }
    }
}

fn random_ipv4_string(rng: &mut StdRng) -> String {
    match rng.gen_range(0..12) {
        0 => format!(
            "192.168.{}.{}",
            rng.gen_range(0..=2),
            rng.gen_range(0..=255)
        ),
        1 => format!("10.0.{}.{}", rng.gen_range(0..=2), rng.gen_range(0..=255)),
        2 => format!(
            "172.{}.0.{}",
            rng.gen_range(14..=33),
            rng.gen_range(0..=255)
        ),
        3 => format!("127.0.0.{}", rng.gen_range(0..=255)),
        4 => format!(
            "169.254.{}.{}",
            rng.gen_range(0..=255),
            rng.gen_range(0..=255)
        ),
        5 => format!("100.{}.0.1", rng.gen_range(64..=127)),
        6 => "8.8.8.8".to_string(),
        7 => "224.0.0.251".to_string(),
        8 => "0.0.0.0".to_string(),
        9 => "255.255.255.255".to_string(),
        10 => format!(
            "{}.{}.{}.{}",
            rng.gen_range(0..=300),
            rng.gen_range(0..=300),
            rng.gen_range(0..=300),
            rng.gen_range(0..=300)
        ),
        _ => "not-an-ip".to_string(),
    }
}

#[test]
fn fuzz_parse_proc_net_arp_only_valid_lan_ips() {
    let mut rng = StdRng::seed_from_u64(FUZZ_SEED.wrapping_add(3));
    let flags_pool = [
        "0x0",
        "0x2",
        "0x6",
        "0X2",
        "2",
        "0xZZ",
        "",
        "0x00000000",
        "0xffffffff",
    ];
    let locals = [
        Ipv4Addr::new(192, 168, 1, 55),
        Ipv4Addr::new(10, 0, 0, 10),
        Ipv4Addr::new(172, 16, 0, 5),
        Ipv4Addr::new(127, 0, 0, 1),
        Ipv4Addr::new(8, 8, 8, 8),
        Ipv4Addr::new(169, 254, 1, 2),
        Ipv4Addr::new(0, 0, 0, 0),
    ];

    for case_idx in 0..2_000usize {
        let local_ip = locals[rng.gen_range(0..locals.len())];
        let mut table = String::from("IP address HW type Flags HW address Mask Device\n");
        let rows = rng.gen_range(0..=16);
        for _ in 0..rows {
            if rng.gen_bool(0.15) {
                table.push_str("garbage line without cols\n");
                continue;
            }
            let ip = random_ipv4_string(&mut rng);
            let flag = flags_pool[rng.gen_range(0..flags_pool.len())];
            table.push_str(&format!("{ip} 0x1 {flag} aa:bb:cc:dd:ee:01 * wlan0\n"));
        }

        let got = parse_proc_net_arp(&table, local_ip);
        let is_local_rfc1918 = {
            let [a, b, _, _] = local_ip.octets();
            !local_ip.is_loopback()
                && !local_ip.is_link_local()
                && !local_ip.is_unspecified()
                && !local_ip.is_multicast()
                && !local_ip.is_broadcast()
                && (a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168))
        };
        if !is_local_rfc1918 {
            assert!(
                got.is_empty(),
                "seed={FUZZ_SEED:#018x} case={case_idx} local={local_ip}: local không phải RFC1918 phải trả rỗng ({got:?})"
            );
        }
        let mut seen = HashSet::new();
        for ip in got {
            assert!(
                is_allowed_lan_ipv4(ip)
                    && ip != local_ip
                    && ip.octets()[0..3] == local_ip.octets()[0..3]
                    && seen.insert(ip),
                "seed={FUZZ_SEED:#018x} case={case_idx} local={local_ip}: trả IP không hợp lệ hoặc trùng {ip}"
            );
        }
    }
}

#[test]
fn fuzz_parse_ip_addr_output_only_valid_lan_ips() {
    let mut rng = StdRng::seed_from_u64(FUZZ_SEED.wrapping_add(4));
    let cidrs = [
        "/24",
        "/16",
        "/8",
        "/32",
        "/0",
        "/33",
        "/999",
        "/abc",
        "/",
        "/24/extra",
        "",
    ];

    for case_idx in 0..2_000usize {
        let mut stdout = String::new();
        let lines = rng.gen_range(0..=10);
        for line_idx in 0..lines {
            let ip = random_ipv4_string(&mut rng);
            let suffix = cidrs[rng.gen_range(0..cidrs.len())];
            match rng.gen_range(0..4) {
                0 => stdout.push_str(&format!(
                    "{line_idx}: wlan0 inet {ip}{suffix} scope global wlan0\n"
                )),
                1 => stdout.push_str(&format!("{line_idx}: eth0 inet6 fe80::1/64 scope link\n")),
                2 => stdout.push_str(&format!("random {ip} inet\n")),
                _ => stdout.push_str(&format!("{line_idx}: lo inet 127.0.0.1/8 scope host lo\n")),
            }
        }

        if let Some(ip) = parse_ip_addr_output(&stdout) {
            assert!(
                is_allowed_lan_ipv4(ip),
                "seed={FUZZ_SEED:#018x} case={case_idx} ip={ip} stdout={stdout:?}: trả địa chỉ không qua is_allowed_lan_ipv4"
            );
        }
    }

    // Kiểm tường minh các trường hợp CIDR hỏng và .0 / .255.
    for bad in [
        "2: wlan0 inet 192.168.1.0/24 scope global wlan0\n",
        "2: wlan0 inet 192.168.1.255/24 scope global wlan0\n",
        "2: wlan0 inet 192.168.1.5/999 scope global wlan0\n",
        "2: wlan0 inet 192.168.1.5/abc scope global wlan0\n",
        "2: wlan0 inet 192.168.1.5/24/extra scope global wlan0\n",
        "2: wlan0 inet 192.168.1.5/ scope global wlan0\n",
    ] {
        assert_eq!(
            parse_ip_addr_output(bad),
            None,
            "seed={FUZZ_SEED:#018x} bad={bad:?}: phải từ chối địa chỉ mạng/broadcast/CIDR lỗi"
        );
    }
}
