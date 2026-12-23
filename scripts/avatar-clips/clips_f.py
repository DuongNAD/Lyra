#!/usr/bin/env python3
"""Năm động tác của màn hình ảo (V-1), mỗi động tác hai bên: `holo_x` (màn bên tay phải nhân vật, tức bên
trái người xem) và `holo_x_r` (bên kia). Đầu ngón chạm mặt màn khai trong liva-ui/src/utils/holoScreen.ts.
   VRM=<model.vrm> RA=<thư mục ra> python3 -B clips_f.py   ->  <RA>/lyra_holo_*.vrma, in khoảng cách ngón - mặt màn"""
import os
import subprocess
import numpy as np
import dung as _dung
from dung import dung, ghi, giai, nguoi, than, curve
from clips import K, S, doi, mat, nhin, nhip, ng, MEM, THA, NAM_LONG

# Trùng HOLO_SPEC (holoScreen.ts).
TRONG, SAU, NGHIENG = .40, .25, np.tan(np.radians(14))


def mat_man(x, y, lui=0.):
    """Điểm trên mặt màn bên tay phải (x âm); `lui` > 0 là lùi về phía thân."""
    return [x, y, SAU - max(0., -x - TRONG) * NGHIENG - lui]


# Chỉ: trỏ duỗi, ba ngón cong hờ. Chạm và vuốt: các ngón khép hờ, không co vuốt.
TRO = ng(((2, 4, 2), (30, 40, 24), (38, 48, 28), (44, 52, 30)), x=(3, 0, -2, -4), c=(14, 24, 14, 18, 20))
KHEP = ng(((2, 4, 3), (4, 6, 4), (6, 9, 6), (10, 12, 8)), x=(1, 0, -1, -3), c=(8, 14, 6, 8, 10))
# Ngón chỉ ngang vào trong màn (về phía con số), lòng bàn tay chếch xuống và ra người xem.
HUONG, LONG, CUC = [-.93, .22, .30], [-.05, -.62, .78], [-.7, -1, -.35]


def cham(x, y, lui=0., f=HUONG, p=LONG, ngon=TRO):
    return S(mat_man(x, y, lui), f, p, CUC, ngon, diem='tip', phan=.6)


def vut(x, y, lui=0.):
    return cham(x, y, lui, f=[-.90, .28, .34], ngon=KHEP)


def tay_(at, f, p, ngon=MEM):
    return S(at, f, p, [-.9, -1, -.25], ngon, diem='palm', phan=.6)


# Đường ra và về đi vòng bên hông, không quét qua vùng trước dưới thắt lưng.
QUA = tay_([-.34, 1.02, .14], [-.25, .25, .93], [.55, -.20, -.80], KHEP)
# Đường vào động tác chỉ: ngón đã duỗi sẵn, không để bàn tay co lại giữa đường.
QUA_TRO = dict(QUA, ng=TRO)


def dau(T, *moc):
    """Quay đầu về màn (độ, âm = sang phải nhân vật)."""
    return nhip(T, *moc)


def mo():
    T = 1.9
    cui = tay_([-.24, 1.14, .27], [.25, .80, .55], [.05, -.30, .95], KHEP)
    vay = tay_([-.46, 1.36, .24], [-.50, .84, .20], [-.30, .02, .95], KHEP)
    cuoi = tay_([-.52, 1.33, .22], [-.75, .62, .22], [-.25, .15, .95], KHEP)
    than_ = {'hy': dau(T, (.45, -10.0), (.85, -17.0), (1.35, -15.0)), 'ny': dau(T, (.6, -5.0), (1.35, -4.0)),
             'cq': dau(T, (.5, -3.0), (1.3, -2.5)), 'hr': dau(T, (.7, -3.0), (1.3, -2.0))}
    tay = {'right': K((0, None), (.28, QUA), (.55, cui), (.92, vay), (1.12, cuoi), (1.35, vay), (T, None))}
    return dict(T=T, than=than_, tay=tay, nhin=nhin(T, (.3, -8, 0), (.6, -20, 2), (1.4, -18, 0)),
                mat=mat(T, brow_surprised=[(.3, 0), (.8, .35), (1.4, 0)], blink=[(.25, 0), (.34, 1), (.48, 0)]))


def cham_man():
    T = 1.6
    than_ = {'hy': dau(T, (.45, -16.0), (1.1, -15.0)), 'ny': dau(T, (.5, -5.0), (1.1, -4.0)),
             'hp': dau(T, (.6, 3.0), (1.0, 2.0))}
    tay = {'right': K((0, None), (.20, QUA), (.52, vut(-.45, 1.25, .055)), (.66, vut(-.45, 1.25)),
                      (.82, vut(-.45, 1.25, .045)), (.98, vut(-.47, 1.28)), (1.14, vut(-.47, 1.28, .05)), (1.36, QUA), (T, None))}
    return dict(T=T, than=than_, tay=tay, cham=[], nhin=nhin(T, (.3, -20, -2), (1.2, -19, -3)),
                mat=mat(T, blink=[(1.2, 0), (1.3, 1), (1.45, 0)]))


def vuot():
    T = 1.5
    than_ = {'hy': dau(T, (.4, -20.0), (.6, -18.0), (.95, -9.0)), 'ny': dau(T, (.45, -6.0), (.95, -3.0)),
             'cq': dau(T, (.45, -3.0), (.95, 1.5))}
    tay = {'right': K((0, None), (.18, QUA), (.46, vut(-.52, 1.27, .03)), (.56, vut(-.52, 1.27, .006)), (.63, vut(-.50, 1.275, .008)),
                      (.70, vut(-.47, 1.28, .009)), (.77, vut(-.45, 1.275, .007)), (.84, vut(-.43, 1.27, .006)), (1.00, vut(-.41, 1.25, .08)), (1.22, QUA), (T, None))}
    return dict(T=T, than=than_, tay=tay, nhin=nhin(T, (.35, -24, 0), (.6, -23, 0), (.9, -12, 0)), mat=mat(T))


def chi():
    T = 2.8
    # Nhìn chỗ đang chỉ trước (~0,7 s), rồi quay về người dùng khi nói; tay vẫn chỉ.
    than_ = {'hy': dau(T, (.55, -27.0), (1.20, -26.0), (1.60, -3.0), (2.2, -3.0)),
             'ny': dau(T, (.60, -8.0), (1.20, -8.0), (1.65, -1.0)), 'hp': dau(T, (.6, 4.0), (1.2, 4.0), (1.6, 0.0)),
             'hr': dau(T, (1.3, 0.0), (1.75, 4.0), (2.2, 3.0)), 'cq': dau(T, (.6, -3.0), (2.1, -2.0))}
    dich = cham(-.46, 1.30, .012)
    tay = {'right': K((0, None), (.17, QUA_TRO), (.40, cham(-.44, 1.27, .06)), (.58, dich), (1.3, doi(dich, 0, .006, 0)),
                      (2.1, dich), (2.45, QUA), (T, None))}
    return dict(T=T, than=than_, tay=tay, nhin=nhin(T, (.30, -26, -2), (1.20, -26, -2), (1.45, 0, 0), (2.4, 0, 0)),
                mat=mat(T, happy=[(1.3, 0), (1.8, .3), (2.2, .25), (2.5, 0)], relaxed_mouth=[(1.5, .9), (2.2, .9)],
                        blink=[(1.26, 0), (1.36, 1), (1.50, 0)]))


def gap():
    T = 1.3
    mo_ = tay_([-.46, 1.27, .24], [-.45, .55, .70], [-.10, -.20, .97], KHEP)
    nam = tay_([-.30, 1.18, .25], [-.15, .55, .82], [.55, -.20, .81], NAM_LONG)
    than_ = {'hy': dau(T, (.3, -14.0), (.7, -8.0)), 'hp': dau(T, (.6, 4.0), (.9, 2.0))}
    tay = {'right': K((0, None), (.20, QUA), (.42, mo_), (.70, nam), (.98, QUA), (T, None))}
    return dict(T=T, than=than_, tay=tay, nhin=nhin(T, (.3, -18, 0), (.75, -8, 0)),
                mat=mat(T, blink=[(.6, 0), (.7, 1), (.86, 0)]))


KENH_DOI_DAU = ('hy', 'ny', 'hr', 'cq', 'sr', 'cr', 'Pr', 'Pq', 'Px')


def guong_clip(c):
    """Lật sang tay trái quanh trục giữa của màn (x = 0 của gốc nhân vật)."""
    def lat(sp):
        if sp is None:
            return None
        s = dict(sp)
        for k in ('at', 'f', 'p', 'pole'):
            s[k] = [-sp[k][0], sp[k][1], sp[k][2]]
        return s
    out = dict(c)
    out['tay'] = {'left': [(t, lat(sp)) for t, sp in c['tay']['right']]}
    out['than'] = {k: ([(t, -v) for t, v in keys] if k in KENH_DOI_DAU else keys) for k, keys in c['than'].items()}
    out['nhin'] = [(t, -a, b) for t, a, b in c['nhin']]
    return out


CLIPS = {}
for _ten, _ham in (('open', mo), ('touch', cham_man), ('swipe', vuot), ('point', chi), ('close', gap)):
    _c = _ham()
    _c['co_tay'] = (48., 38.)
    CLIPS['lyra_holo_' + _ten] = _c
    CLIPS['lyra_holo_' + _ten + '_r'] = guong_clip(_c)

if __name__ == '__main__':
    for ten, clip in CLIPS.items():
        t, KQ, info = dung(clip)
        ghi(ten, clip, t, KQ)
        hut = max((h for *_, h, _x in info), default=0)
        print(ten, round(float(t[-1]), 2), 'ik hut mm', hut)
        subprocess.run(['node', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'chan_khop.mjs'), f'{_dung.RA}/{ten}.vrma'], check=True)
