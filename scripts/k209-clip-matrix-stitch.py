"""
k209-clip-matrix-stitch.py — Ghép 1 tờ ảnh/clip (22 nhân vật × 3 khung) + bản đồ nhiệt 25×22 + bảng MD.
Gọi tự động từ `scripts/k209-clip-matrix.mjs`.
"""
import json
import os
import sys
from PIL import Image, ImageDraw, ImageFont


def load_font(bold: bool, size: int):
    candidates = (
        [r"C:\Windows\Fonts\segoeuib.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"]
        if bold
        else [r"C:\Windows\Fonts\segoeui.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"]
    )
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def main():
    if len(sys.argv) < 4:
        print("Usage: python k209-clip-matrix-stitch.py <results.json> <cells_dir> <out_dir>", file=sys.stderr)
        sys.exit(2)

    results_path, cells_dir, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    os.makedirs(out_dir, exist_ok=True)
    sheets_dir = os.path.join(out_dir, "sheets")
    os.makedirs(sheets_dir, exist_ok=True)

    with open(results_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    results = data["results"]
    clips = data["clips"]
    chars = data["characters"]

    by_clip_char = {(r["clipId"], r["charId"]): r for r in results}

    f_h1 = load_font(True, 26)
    f_h2 = load_font(False, 16)
    f_cell = load_font(True, 15)
    f_badge = load_font(True, 13)
    f_hm_lbl = load_font(False, 13)
    f_hm_b = load_font(True, 13)

    # 1. Build 1 contact sheet per clip (4 cols x 6 rows = up to 24 slots for 22 characters)
    cols = 4
    rows = (len(chars) + cols - 1) // cols
    cell_w, cell_h = 540, 245
    cap_h = 30
    pad = 12
    hdr_h = 74
    sheet_w = pad + cols * (cell_w + pad)
    sheet_h = hdr_h + pad + rows * (cell_h + cap_h + pad)

    clip_stats = []

    for clip in clips:
        cid = clip["uniqueKey"]
        clip_rows = [by_clip_char[(cid, ch["id"])] for ch in chars if (cid, ch["id"]) in by_clip_char]
        suspects = [r for r in clip_rows if r["status"] == "suspect"]
        arm_cnt = sum(1 for r in clip_rows if "tay_vao_than" in r["reasons"])
        hair_cnt = sum(1 for r in clip_rows if "toc_qua_mat" in r["reasons"])
        dur = clip_rows[0]["durationS"] if clip_rows else 0.0

        clip_stats.append({
            "clipId": cid,
            "group": clip["group"],
            "relPath": clip["relPath"],
            "durationS": dur,
            "totalChars": len(clip_rows),
            "suspectCount": len(suspects),
            "armFlagCount": arm_cnt,
            "hairFlagCount": hair_cnt,
            "maxArmPenMm": max((r["maxArmPenMm"] for r in clip_rows), default=0.0),
            "maxHairPenMm": max((r["maxHairPenMm"] for r in clip_rows), default=0.0),
        })

        sheet = Image.new("RGB", (sheet_w, sheet_h), (11, 15, 23))
        draw = ImageDraw.Draw(sheet)

        draw.rectangle([0, 0, sheet_w, hdr_h], fill=(15, 23, 42))
        draw.text(
            (pad, 10),
            f"K209 Ma trận clip × 22 nhân vật — {cid} ({clip['group']}, {dur:.2f}s)",
            fill=(248, 250, 252),
            font=f_h1,
        )
        summary_color = (252, 165, 165) if suspects else (134, 239, 172)
        draw.text(
            (pad, 44),
            f"Nghi xuyên: {len(suspects)}/{len(clip_rows)} nhân vật (tay vào thân: {arm_cnt}, tóc qua mặt: {hair_cnt})   |   Mỗi ô: Đầu | Giữa | Đỉnh   |   Viền đỏ: tay-thân, viền vàng: tóc-mặt, viền xanh: sạch",
            fill=summary_color,
            font=f_h2,
        )

        for idx, ch in enumerate(chars):
            r_idx, c_idx = divmod(idx, cols)
            x = pad + c_idx * (cell_w + pad)
            y = hdr_h + pad + r_idx * (cell_h + cap_h + pad)
            rec = by_clip_char.get((cid, ch["id"]))
            img_path = os.path.join(cells_dir, f"{cid}__{ch['id']}.jpg")
            if os.path.exists(img_path):
                tile = Image.open(img_path).resize((cell_w, cell_h), Image.Resampling.LANCZOS)
                sheet.paste(tile, (x, y))

            reasons = rec["reasons"] if rec else []
            has_arm = "tay_vao_than" in reasons
            has_hair = "toc_qua_mat" in reasons
            if has_arm and has_hair:
                border_col = (192, 132, 252)  # purple
                cap_bg = (88, 28, 135)
                badge = f"NGHI XUYÊN: TAY {rec['maxArmPenMm']:.0f}mm + TÓC {rec['maxHairPenMm']:.0f}mm"
            elif has_arm:
                border_col = (239, 68, 68)  # red
                cap_bg = (127, 29, 29)
                badge = f"NGHI XUYÊN TAY ({rec['worstArmBone']} {rec['maxArmPenMm']:.0f}mm)"
            elif has_hair:
                border_col = (245, 158, 11)  # amber
                cap_bg = (120, 53, 15)
                badge = f"NGHI XUYÊN TÓC ({rec['maxHairPenMm']:.0f}mm)"
            else:
                border_col = (34, 197, 94)  # green
                cap_bg = (22, 34, 52)
                badge = "SẠCH"

            draw.rectangle([x, y + cell_h, x + cell_w, y + cell_h + cap_h], fill=cap_bg)
            draw.text((x + 8, y + cell_h + 6), ch["name"], fill=(248, 250, 252), font=f_cell)
            b_col = (254, 202, 202) if has_arm or has_hair else (134, 239, 172)
            bw = draw.textlength(badge, font=f_badge)
            draw.text((x + cell_w - bw - 8, y + cell_h + 7), badge, fill=b_col, font=f_badge)
            bw_px = 4 if (has_arm or has_hair) else 2
            for b in range(bw_px):
                draw.rectangle([x + b, y + b, x + cell_w - 1 - b, y + cell_h + cap_h - 1 - b], outline=border_col)

        sheet.save(os.path.join(sheets_dir, f"sheet_{cid}.png"))

    # 2. Build master 25 x 22 heatmap overview image
    left_w = 240
    top_h = 135
    cw, ch_px = 54, 30
    hm_w = left_w + len(chars) * cw + 140
    hm_h = top_h + len(clips) * ch_px + 54
    hm = Image.new("RGB", (hm_w, hm_h), (11, 15, 23))
    hd = ImageDraw.Draw(hm)
    hd.text(
        (16, 12),
        f"K209 — Bản đồ tổng hợp ma trận {len(clips)} clip × {len(chars)} nhân vật (Bellatrix + 21 Roster K197)",
        fill=(248, 250, 252),
        font=load_font(True, 20),
    )
    total_cells = len(results)
    total_sus = sum(1 for r in results if r["status"] == "suspect")
    hd.text(
        (16, 40),
        f"Tổng {total_cells} ô (×3 khung = {total_cells*3} khung): Sạch {total_cells-total_sus} | Nghi xuyên {total_sus}   [Xanh=Sạch, Đỏ=Tay vào thân, Vàng=Tóc qua mặt, Tím=Cả hai]",
        fill=(186, 230, 253),
        font=f_h2,
    )

    # Column headers (vertical rotated labels)
    for j, ch in enumerate(chars):
        lbl_im = Image.new("RGBA", (110, 24), (0, 0, 0, 0))
        ld = ImageDraw.Draw(lbl_im)
        ld.text((2, 4), ch["name"][:14], fill=(226, 232, 240), font=f_hm_lbl)
        rot = lbl_im.rotate(60, expand=True)
        hm.paste(rot, (left_w + j * cw + 4, top_h - rot.height - 4), rot)

    for i, clip in enumerate(clips):
        cid = clip["uniqueKey"]
        y = top_h + i * ch_px
        hd.text((12, y + 7), cid, fill=(226, 232, 240), font=f_hm_lbl)
        row_sus = 0
        for j, ch in enumerate(chars):
            x = left_w + j * cw
            rec = by_clip_char.get((cid, ch["id"]))
            reasons = rec["reasons"] if rec else []
            has_arm = "tay_vao_than" in reasons
            has_hair = "toc_qua_mat" in reasons
            if has_arm and has_hair:
                bg = (147, 51, 234)
                txt = f"A+H"
                row_sus += 1
            elif has_arm:
                bg = (185, 28, 28)
                txt = f"{rec['maxArmPenMm']:.0f}"
                row_sus += 1
            elif has_hair:
                bg = (180, 83, 9)
                txt = f"H{rec['maxHairPenMm']:.0f}"
                row_sus += 1
            else:
                bg = (21, 128, 61)
                txt = "OK"
            hd.rectangle([x + 2, y + 2, x + cw - 2, y + ch_px - 2], fill=bg)
            tw_t = hd.textlength(txt, font=f_hm_b)
            hd.text((x + (cw - tw_t) / 2, y + 7), txt, fill=(255, 255, 255), font=f_hm_b)

        cnt_col = (252, 165, 165) if row_sus > 0 else (134, 239, 172)
        hd.text((left_w + len(chars) * cw + 12, y + 7), f"{row_sus}/{len(chars)} nghi", fill=cnt_col, font=f_hm_b)

    hm_path = os.path.join(out_dir, "tong_hop_ma_tran_25x22.png")
    hm.save(hm_path)

    # 3. Write Markdown table report
    md_lines = [
        f"# K209 — Kết quả ma trận {len(clips)} clip × {len(chars)} nhân vật",
        "",
        f"- **Tổng số ô:** `{total_cells}` (`{total_cells * 3}` khung hình: Đầu / Giữa / Đỉnh)",
        f"- **Ô sạch:** `{total_cells - total_sus}` | **Ô nghi xuyên:** `{total_sus}`",
        f"- **Bản đồ tổng hợp:** `tong_hop_ma_tran_25x22.png`",
        f"- **Tờ chi tiết từng clip (`{len(clips)}` tờ):** `sheets/sheet_<clip>.png`",
        "",
        "## 1. Bảng tổng hợp theo từng clip",
        "",
        "| Clip | Nguồn | Thời lượng | Nghi xuyên / 22 | Tay vào thân | Tóc qua mặt | Xuyên tay tối đa | Xuyên tóc tối đa | Tờ ảnh |",
        "|---|---|---:|---:|---:|---:|---:|---:|---|",
    ]
    for st in sorted(clip_stats, key=lambda s: (-s["suspectCount"], -s["maxArmPenMm"], s["clipId"])):
        md_lines.append(
            f"| `{st['clipId']}` | `{st['group']}` | {st['durationS']:.2f}s | **{st['suspectCount']}/{st['totalChars']}** | {st['armFlagCount']} | {st['hairFlagCount']} | {st['maxArmPenMm']:.1f} mm | {st['maxHairPenMm']:.1f} mm | `sheets/sheet_{st['clipId']}.png` |"
        )

    md_lines += [
        "",
        "## 2. Danh sách ô nghi xuyên (xếp theo độ sâu xuyên giảm dần)",
        "",
        "| Clip | Nhân vật | Lý do | Xuyên tay (mm) | Xương tay | Xuyên tóc (mm) | Khớp tóc | Khung nặng nhất |",
        "|---|---|---|---:|---|---:|---|---|",
    ]
    sus_sorted = sorted(
        [r for r in results if r["status"] == "suspect"],
        key=lambda r: (-max(r["maxArmPenMm"], r["maxHairPenMm"]), r["clipId"], r["charName"]),
    )
    if not sus_sorted:
        md_lines.append("| *(Không có ô nào vượt ngưỡng nghi xuyên)* | — | — | 0 | — | 0 | — | — |")
    else:
        for r in sus_sorted:
            md_lines.append(
                f"| `{r['clipId']}` | {r['charName']} | `{', '.join(r['reasons'])}` | {r['maxArmPenMm']:.1f} | `{r['worstArmBone'] or '—'}` | {r['maxHairPenMm']:.1f} | `{r['worstHairJoint'] or '—'}` | `{r['worstFrame'] or '—'}` |"
            )

    with open(os.path.join(out_dir, "ma_tran_bang.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(md_lines) + "\n")

    print(f"STITCHED_OK: {len(clips)} sheets + heatmap + ma_tran_bang.md (suspect={total_sus}/{total_cells})")


if __name__ == "__main__":
    main()
