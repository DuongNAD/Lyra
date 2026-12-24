"""Huấn luyện và chấm bộ phân loại Thường/Khó của router (hàng U14a).

Hồi quy logistic trên embedding `multilingual-e5-small` (tiền tố `query: `). Mọi siêu tham số
và ngưỡng chọn bằng kiểm chéo trên tập dev; tập test chỉ dùng để chấm.

    python -X utf8 scripts/eval/train-router-do-kho.py <thư mục embedding> [--ghi]

Cần: numpy, onnxruntime, tokenizers. `--ghi` ghi lại tệp trọng số mà Rust nạp lúc biên dịch.
"""

import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

GOC = Path(__file__).resolve().parents[2]
DU_LIEU = GOC / "data/eval/router_vi.json"
TRONG_SO = GOC / "liva-native-core/src/agent/graph/data/do_kho_e5.json"
# Trên dev, tối đa bao nhiêu phần câu Thường được phép bị đẩy sang model lớn.
TRAN_DAY_NHAM = 0.10
SO_MAU_DOI_CHIEU = 3


def nap_embedder(thu_muc):
    tok = Tokenizer.from_file(str(Path(thu_muc) / "tokenizer.json"))
    tok.no_padding()
    phien = ort.InferenceSession(str(Path(thu_muc) / "model.onnx"), providers=["CPUExecutionProvider"])
    ten_vao = {i.name for i in phien.get_inputs()}

    def nhung(cau):
        ids = np.array([tok.encode("query: " + cau).ids], np.int64)
        vao = {"input_ids": ids, "attention_mask": np.ones_like(ids), "token_type_ids": np.zeros_like(ids)}
        v = phien.run(None, {k: x for k, x in vao.items() if k in ten_vao})[0][0].mean(0)
        return v / np.linalg.norm(v)

    return nhung


def hoc(E, y, lam, vong=1500):
    tam = E.mean(0)
    A, w, b = (E - tam) * 10, np.zeros(E.shape[1]), 0.0
    for _ in range(vong):
        g = 1 / (1 + np.exp(-(A @ w + b))) - y
        w -= 0.05 * (A.T @ g + lam * w) / len(y)
        b -= 0.05 * g.mean()
    return w * 10, b - (tam * 10) @ w


def xac_suat(E, m):
    return 1 / (1 + np.exp(-(E @ m[0] + m[1])))


def kiem_cheo(E, y, lam, phan):
    q = np.zeros(len(y))
    for k in range(phan.max() + 1):
        q[phan == k] = xac_suat(E[phan == k], hoc(E[phan != k], y[phan != k], lam))
    return q


def main():
    nhung = nap_embedder(sys.argv[1])
    bo = json.loads(DU_LIEU.read_text(encoding="utf8"))
    tap = {}
    for ten in ("dev", "test"):
        cau = [x["cau"] for x in bo[ten]]
        tap[ten] = cau, np.array([nhung(c) for c in cau]), np.array([int(x["nhan"] == "kho") for x in bo[ten]])
    cau_dev, E, y = tap["dev"]
    phan = np.random.default_rng(3).permutation(len(y)) % 10

    ket = []
    for lam in (0.03, 0.1, 0.3, 1, 3):
        q = kiem_cheo(E, y, lam, phan)
        ket.append((-np.mean(y * np.log(q + 1e-9) + (1 - y) * np.log(1 - q + 1e-9)), lam, q))
    _, lam, q = min(ket, key=lambda x: x[0])
    nguong = next(t for t in np.arange(0.3, 0.95, 0.01) if (q[y == 0] > t).mean() <= TRAN_DAY_NHAM)
    m = hoc(E, y, lam)
    tam = E.mean(0) / np.linalg.norm(E.mean(0))
    print(f"lam={lam} nguong={nguong:.2f} | dev kiem cheo dung {np.mean((q > nguong) == y):.1%}")

    _, Et, yt = tap["test"]
    p = xac_suat(Et, m) > nguong
    r = np.random.default_rng(0).integers(0, len(yt), (4000, len(yt)))
    lo, hi = np.percentile((p == yt)[r].mean(1), [2.5, 97.5])
    print(f"test giu kin: dung {np.mean(p == yt):.1%} [{lo:.1%}-{hi:.1%}] | bat duoc kho {p[yt == 1].mean():.1%} | day nham thuong {p[yt == 0].mean():.1%}")
    print(f"giong tam E5: thap nhat dev {(E @ tam).min():.3f}, test {(Et @ tam).min():.3f}")

    if "--ghi" in sys.argv:
        so = lambda v: [float(f"{x:.6g}") for x in v]
        chon = [i for lop in (0, 1) for i in np.where(y == lop)[0][:SO_MAU_DOI_CHIEU]]
        mau = [{"cau": cau_dev[i], "vector": so(E[i]), "diem": float(E[i] @ m[0] + m[1])} for i in chon]
        ra = {
            "mo_hinh": "intfloat/multilingual-e5-small",
            "nguong_logit": float(np.log(nguong / (1 - nguong))),
            "bias": float(m[1]),
            "trong_so": so(m[0]),
            "tam_e5": so(tam),
        }
        TRONG_SO.write_text(json.dumps(ra, ensure_ascii=False) + "\n", encoding="utf8", newline="\n")
        TRONG_SO.with_name("do_kho_e5_mau.json").write_text(json.dumps(mau, ensure_ascii=False) + "\n", encoding="utf8", newline="\n")


if __name__ == "__main__":
    main()
