# Clip chuyển động mẫu Tripo (ngoài git)

Thư mục này chứa các clip `.vrma` làm từ chuyển động mẫu (`preset:biped:*`) của Tripo
Studio, ghép lên bộ xương của Lyra. **Các tệp `.vrma` / `.glb` ở đây không nằm trong
repo** (`.gitignore` chặn): chúng là Paid Output của tài khoản Tripo của chủ dự án
(ToS Tripo 13/11/2026 mục 5.2.2), dùng được trong app và phát hành kèm bản cài, nhưng
repo công khai thì không chứa chúng. Xem `LICENSE-ASSETS.md`.

## App dùng thế nào

Trong `liva-ui/src/assets/avatar-animations.json`, khoá nào có `preferredClip` trỏ vào
`/animations/tripo/...` thì khi nạp bộ clip mặc định, app thử tệp đó trước. Thiếu tệp
hoặc tệp hỏng thì app lặng lẽ dùng `clip` cũ ở `public/animations/lyra/`, nên bản
dựng không có thư mục này (CI, bản clone mới) vẫn chạy như trước.

Bảng ghép app đang dùng (nguồn: `avatar-animations.json`, mẫu theo `scripts/tripo-motion/manifest.json`):

| Khoá app | Mẫu Tripo | Đoạn giữ lại | Nét mặt chép từ |
|---|---|---|---|
| `idle_breathe` | `standing_relax` (lặp) | cả clip | `lyra_idle_breathe` |
| `bow` | `bow` | 0,5–5 s | `lyra_bow_thanks` |
| `walk` | `greet_01` (chỉ lấy nhịp chân và tay trái) | làm thành vòng 1,18 s; thân, tay, ngón tự dựng | không có |

Chỉ ba khoá trên được che clip trong repo (bài thử `tripoPreferredClips.test.ts` giữ danh sách này).
`happy` (`clap`), `greet` (`greet_02`), `laugh` (`laugh_02`) và `hands_on_hips` (`fold_arms`) đã bỏ
sau khi so ảnh ngày 23/12/2026: clip Lyra trong repo rõ nghĩa hơn, `fold_arms` còn sai nghĩa (khoanh tay).
`manifest.json` vẫn dựng ra các tệp này nhưng app không nạp.

Khoá `idle` không còn dùng mẫu Tripo: dáng đứng dồn trọng tâm tự dựng nằm trong repo
(`lyra/lyra_idle_breathe.vrma`).

Đã thử nhưng không dùng: `scared_01`/`frightened` cho ngạc nhiên (quay lưng, che mặt), `wave_goodbye_01` (quỳ một gối), `wave_goodbye_02`/`depressed`/`greet_01`/`greet_04` (đi xa 2–4 m), `angry_01` (dậm chân, quá gắt), `cry`/`sob` (quá nặng cho trợ lý), `agree` (giơ ngón cái 4 s, không thay được cái gật đầu 1 s).

Mẫu Tripo chỉ có xương thân, không có nét mặt. Bộ chuyển chép kênh biểu cảm
(happy, aa, blink…) và hướng nhìn từ clip Lyra cũ cùng cử chỉ, kéo giãn cho khớp độ dài
(clip lặp thì lặp nguyên nhịp), nên mặt vẫn cười, chớp mắt, nhìn theo như clip cũ.
Chớp mắt tự động của app vẫn chạy (app lấy giá trị lớn hơn giữa clip và tự động).

## Dựng lại các tệp

Cần tài khoản Tripo Studio **trả phí** của chính bạn (Output gói miễn phí là công khai,
ToS mục 5.2.1) và một model Lyra/Bellatrix đã gắn xương (rig) trên Tripo.

1. Với mỗi `preset` trong `scripts/tripo-motion/manifest.json`, chạy ghép chuyển động
   (retarget) mẫu `preset:biped:<preset>` lên model đã rig, tải clip `.glb` về và đặt
   tên `<preset>.glb` trong một thư mục riêng (dữ liệu tải về, đừng để chung với script).
   Ghép mẫu có sẵn không tốn credit ở thời điểm 16/12/2026.
2. Chuyển cả bộ (cần `numpy`):

   ```bash
   python3 -I scripts/tripo-motion/tripo2vrma.py --manifest scripts/tripo-motion/manifest.json --clips-dir <thư mục .glb> --vrm <model.vrm> --out-dir liva-ui/public/animations/tripo --repo-root .
   ```

   `--vrm` là model app đang dùng (bộ nạp three-vrm-animation tự co độ dời hông theo
   chiều cao từng model, nên một bộ clip dùng được cho các model cùng kiểu xương).
3. Dựng lại `liva-ui` (`npm run build:ui`) để các tệp vào `dist`.

Bộ chuyển giữ nguyên dấu nguồn gốc Tripo trong `asset.generator` / `extras` của từng
tệp (ToS mục 3.2 cấm gỡ nhãn nguồn gốc). Đừng commit các tệp ra.
