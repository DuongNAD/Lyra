"""Năm clip: vén tóc, ngại ngùng, tò mò, xong việc, hỏi xác nhận. Toạ độ như clips.py (mh làm thân dựng).

    VRM=<mhjrt10.vrm> python3 -B clips_e.py [tên...]   ->  liva-ui/public/animations/lyra/<tên>.vrma (đã chặn khớp)
"""
import json
import os
import subprocess
import sys

import numpy as np
from scipy.spatial.transform import Rotation as Rt

import dung
from dung import N0, R0, FPS, curve
from clips import MEM, THA, S, ben, doi, mat, nhin, ng

# Ngón trỏ và giữa duỗi để lướt theo tóc, hai ngón còn lại co.
HAI_NGON = ng(((4, 10, 6), (8, 16, 9), (34, 44, 24), (42, 48, 26)), x=(3, 0, -3, -6), c=(0, 6, 0, 4, 6))
TRO = ng(((10, 22, 12), (46, 58, 32), (52, 64, 34), (56, 66, 36)), x=(1, 0, -1, -3), c=(10, 16, 4, 10, 12))
LIKE = ng(((78, 92, 55), (82, 96, 58), (84, 96, 58), (86, 92, 55)), x=(1, 0, -1, -2), c=(0, -18, -12, 0, 0))
MOI = ng(((6, 10, 6), (12, 18, 10), (20, 26, 14), (28, 32, 16)), x=(5, 1, -3, -8), c=(4, 24, 4, 8, 10))
DAN = ng(((24, 34, 18), (30, 42, 22), (36, 46, 24), (40, 48, 26)), x=(1, 0, -1, -3), c=(14, 22, 14, 18, 20))


def K(*moc):
    return list(moc)


def cong(T, *moc):
    return [(0, 0)] + list(moc) + [(T, 0)]


def ven_toc():
    T = 4.6
    duong = [(1.25, (-.066, 1.462, .062)), (1.75, (-.078, 1.466, .026)), (2.25, (-.080, 1.444, -.008)),
             (2.65, (-.068, 1.413, -.030))]

    def toc(u):
        u = min(max(u, duong[0][0]), duong[-1][0])
        at = [float(np.interp(u, [t for t, _ in duong], [p[i] for _, p in duong])) for i in range(3)]
        return S(at, [.24, .55, -.80], [.95, -.05, .30], [-.25, -1, .65], HAI_NGON, 'head', 'tip', .6)
    truoc = S([-.068, 1.455, .085], [.34, .62, -.70], [.90, -.10, .42], [-.25, -1, .65], HAI_NGON, 'head', 'tip', .6)
    sau = S([-.076, 1.420, -.011], [.20, .42, -.88], [.95, .08, .30], [-.4, -1, .7], THA, 'head', 'tip', .6)
    nua = S([-.085, 1.20, .19], [.42, .84, .12], [.62, -.25, -.74], [-.35, -1, .5], THA)
    than = {'Px': cong(T, (.9, .012), (3.0, .012), (4.1, 0)), 'Pr': cong(T, (.9, 1.8), (3.0, 1.8), (4.1, 0)),
            'cp': cong(T, (.5, .9), (1.3, -1.0), (3.0, -.6)), 'cy': cong(T, (1.3, -3.0), (2.8, -2.4), (3.9, 0)),
            'np': cong(T, (1.4, 2.0), (2.6, 1.6), (3.8, 0)), 'nr': cong(T, (1.3, 4.0), (2.4, 5.0), (3.3, 2.4), (4.1, 0)),
            'hr': cong(T, (.5, -1.2), (1.45, 6.5), (2.6, 8.5), (3.4, 3.0), (4.2, 0)),
            'hy': cong(T, (1.35, -6.0), (2.5, -3.0), (3.4, 3.0), (4.2, 0)), 'hp': cong(T, (1.4, 4.0), (2.6, 2.0), (3.4, -1.5)),
            'raiseR': cong(T, (.3, -1.2), (1.1, 3.0), (2.5, 2.4), (3.4, 0))}
    tay = {'right': K((0, None), (.18, None), (.72, nua), (1.25, truoc), (1.78, toc(1.75)), (2.30, toc(2.25)),
                      (2.75, sau), (2.95, sau), (3.45, nua), (4.20, None), (T, None)),
           'left': K((0, None), (1.4, ben('left', .016, 0, .010)), (3.1, ben('left', .012, 0, .004)), (T, None))}
    return dict(T=T, than=than, tay=tay, tre=.8, cham=[('right', (1.0, 1.3, 2.6, 2.95, toc))],
                mat=mat(T, relaxed_eye=[(.9, 0), (1.5, .5), (2.4, .35), (3.0, 0)], brow_happy=[(1.2, .9), (2.9, 1)],
                        blink_smile=[(2.3, 0), (2.8, .55), (3.4, .4), (3.8, 0)], relaxed_mouth=[(1.4, 1)],
                        blink=[(.50, 0), (.62, 1), (.82, 0), (3.55, 0), (3.67, 1), (3.86, 0)]),
                nhin=nhin(T, (.45, 0, 0), (.7, -16, -8), (1.5, -12, -10), (2.3, 3, -7), (3.0, 2, 2), (3.4, 0, 0)))


# Khuỷu (ra ngoài, ra trước) và khoảng cách hai bàn tay tới bụng, dò bằng thước tay áo.
NGAI = (.724, -.047, .25, -.005)


def ngai_ngung():
    T = 4.0
    px, pz, z, y = NGAI
    P = S([.030, 1.118 + y, z], [.82, -.50, .28], [.16, -.05, -.99], [-px, -1, pz], DAN, 'chest', 'palm', .5)
    Q = S([.062, 1.092 + y, z - .019], [-.82, -.50, .28], [-.16, .05, -.99], [px, -1, pz], DAN, 'chest', 'palm', .5)

    def lac(sp, dx, dy):
        return doi(sp, dx, dy, 0)
    # Đưa tay lên theo đường bên hông, không quét ngang trước vùng dưới thắt lưng.
    nuaP = S([-.165, 1.085, .120], [.55, -.45, .70], [.55, -.30, -.78], [-.7, -1, -.1], THA, 'chest', 'wrist', .6)
    nuaQ = S([.255, 1.085, .120], [-.55, -.45, .70], [-.55, -.30, -.78], [.7, -1, -.1], THA, 'chest', 'wrist', .6)
    than = {'Px': cong(T, (.4, -.004), (1.3, .014), (2.4, .006), (3.2, .016)), 'Py': cong(T, (.45, -.004), (1.2, -.010), (3.0, -.008)),
            'Pq': cong(T, (1.0, 3.0), (2.3, -2.0), (3.1, 2.0)),
            'sp': cong(T, (.3, -.8), (1.1, 2.6), (3.0, 2.2)), 'cp': cong(T, (.35, -1.0), (1.2, 3.4), (3.0, 2.8)),
            'cy': cong(T, (1.2, -3.5), (2.3, 2.5), (3.1, -2.0)),
            'np': cong(T, (.3, -1.5), (1.0, 6.0), (2.0, 5.0), (3.1, 6.0)),
            'hp': cong(T, (.3, -2.5), (1.05, 12.0), (1.8, 11.0), (2.35, 6.5), (2.9, 9.0), (3.3, 7.0)),
            'hr': cong(T, (.5, 1.0), (1.3, -8.0), (2.3, -10.0), (3.2, -5.0)), 'hy': cong(T, (1.1, 8.0), (2.0, 6.0), (2.5, -2.0), (3.3, 3.0)),
            'raiseL': cong(T, (1.0, 5.0), (3.0, 4.0)), 'raiseR': cong(T, (1.1, 5.0), (3.1, 4.0))}
    tay = {'right': K((0, None), (.12, None), (.55, nuaP), (.95, P), (1.5, lac(P, .010, .006)), (2.1, P), (2.7, lac(P, .008, .004)), (3.15, P), (3.52, nuaP), (3.92, None), (T, None)),
           'left': K((0, None), (.18, None), (.62, nuaQ), (1.05, Q), (1.6, lac(Q, .010, .006)), (2.2, Q), (2.8, lac(Q, .008, .004)), (3.2, Q), (3.57, nuaQ), (3.95, None), (T, None))}
    return dict(T=T, than=than, tay=tay, tre=.9, giay_xoay=('right', [(0, 0, 0), (.7, 0, 0), (1.3, 8, 4), (1.75, 2, 2), (2.2, 9, 4), (3.1, 6, 3), (3.8, 0, 0), (T, 0, 0)]),
                mat=mat(T, brow_sad=[(.5, 0), (1.1, .5), (3.0, .4), (3.5, 0)], relaxed_eye=[(.6, 0), (1.1, .35), (1.9, .25), (2.3, 0)],
                        relaxed_mouth=[(.8, .5), (2.4, 1)], brow_happy=[(1.0, .3), (2.5, .9)],
                        blink_smile=[(2.3, 0), (2.75, .45), (3.2, .35), (3.6, 0)],
                        blink=[(.55, 0), (.68, 1), (.90, 0), (1.95, 0), (2.07, 1), (2.25, 0)]),
                nhin=nhin(T, (.35, 0, 0), (.75, 6, -22), (1.9, 8, -24), (2.3, 0, 16), (2.95, -2, 17), (3.3, 4, -12), (3.7, 0, 0)))


def to_mo():
    T = 3.2
    # Mu bàn tay quay ra người xem, ngón trỏ chạm cạnh cằm, ngón cái đỡ dưới.
    C = S([.030, 1.368, .084], [.42, .72, -.55], [.52, -.04, .85], [-.45, -1, .30], TRO, 'head', 'tip', .55)
    nua = S([-.045, 1.20, .19], [.45, .82, .2], [.5, -.3, .81], [-.7, -1, .2], TRO)
    than = {'Px': cong(T, (.35, .006), (1.0, -.012), (2.4, -.010)), 'Pr': cong(T, (1.0, -1.8), (2.4, -1.5)),
            'sp': cong(T, (.3, .8), (.9, -1.2), (2.4, -.8)), 'cp': cong(T, (.3, 1.0), (.95, -1.6), (2.4, -1.0)),
            'cr': cong(T, (1.0, -2.0), (2.4, -1.8)), 'nr': cong(T, (.3, -1.0), (1.0, 4.5), (1.8, 4.0), (2.4, 4.8)),
            'hr': cong(T, (.3, -1.5), (.95, 6.4), (1.25, 5.4), (1.9, 6.0), (2.5, 5.6)),
            'hp': cong(T, (.3, 3.0), (.9, -5.0), (1.3, -3.6), (2.4, -4.0)), 'hy': cong(T, (.9, -6.0), (1.7, -7.0), (2.4, 2.0)),
            'raiseR': cong(T, (.3, -1.0), (.9, 3.5), (2.4, 3.0))}
    tay = {'right': K((0, None), (.10, None), (.48, nua), (.92, C), (1.18, doi(C, 0, -.006, .004)), (1.42, C), (2.20, C), (2.62, nua), (3.10, None), (T, None)),
           'left': K((0, None), (.9, ben('left', .018, .004, .014)), (2.4, ben('left', .016, .002, .010)), (T, None))}
    return dict(T=T, than=than, tay=tay, tre=.8, cham=[('right', (.62, .92, 2.20, 2.45, C))],
                mat=mat(T, brow_surprised=[(.3, 0), (.8, .85), (2.3, .7), (2.8, 0)], surprised_eye=[(.3, 0), (.85, .65), (2.3, .5), (2.75, 0)],
                        relaxed_mouth=[(.6, .5), (2.8, 1)],   # đang nghĩ: miệng khép, mày nhướn và mắt mở
                        blink=[(.40, 0), (.52, 1), (.70, 0), (2.45, 0), (2.57, 1), (2.75, 0)]),
                nhin=nhin(T, (.3, -4, -4), (.65, 22, 22), (1.6, 24, 23), (1.95, -14, 18), (2.4, 0, 2), (2.8, 0, 0)))


def xong():
    T = 2.0
    L_ = S([-.130, 1.175, .235], [.10, .05, .99], [.99, 0, -.10], [-.65, -1, -.15], LIKE, 'chest', 'wrist', .6)
    lay = S([-.140, 1.070, .170], [.10, -.35, .93], [.99, 0, -.10], [-.65, -1, -.15], LIKE, 'chest', 'wrist', .6)
    than = {'Py': cong(T, (.22, -.006), (.55, .004), (.72, -.012), (1.0, -.003), (1.4, -.005)),
            'sp': cong(T, (.3, -1.0), (.68, 1.8), (1.0, .4)), 'cp': cong(T, (.3, -1.4), (.70, 2.6), (1.05, .6)),
            'np': cong(T, (.35, -2.5), (.70, 7.0), (.98, -1.0), (1.2, 2.0)),
            'hp': cong(T, (.38, -5.0), (.74, 13.0), (1.02, -2.5), (1.26, 4.0), (1.55, 0)),
            'hr': cong(T, (.8, 3.0), (1.4, 5.0)), 'raiseR': cong(T, (.25, -1.0), (.65, 3.0), (1.4, 2.0))}
    tay = {'right': K((0, None), (.06, None), (.32, lay), (.64, doi(L_, 0, .016, .008)), (.82, L_), (1.40, L_), (1.95, None), (T, None)),
           'left': K((0, None), (.6, ben('left', .014, 0, .006)), (T, None))}
    return dict(T=T, than=than, tay=tay, tre=.6,
                mat=mat(T, blink_smile=[(.45, 0), (.80, .9), (1.45, .8), (1.75, 0)], brow_happy=[(.6, 1), (1.5, 1)],
                        happy_mouth=[(.4, 0), (.75, .45), (1.45, .35), (1.8, 0)], relaxed_mouth=[(.5, .6), (1.6, 1)]),
                nhin=nhin(T, (.5, 0, -2), (.95, 0, 2)))


def hoi():
    T = 3.6
    M = S([-.112, 1.140, .258], [-.42, -.10, .90], [.12, .98, .14], [-.3, -1, -.3], MOI, 'chest', 'palm', .6)
    lay = S([-.140, 1.070, .170], [-.35, -.22, .91], [.60, .78, .14], [-.3, -1, -.3], THA, 'chest', 'palm', .6)
    than = {'Pz': cong(T, (.3, -.008), (.95, .016), (2.9, .014)), 'Py': cong(T, (.95, -.006), (1.8, -.002), (2.7, -.006)),
            'sp': cong(T, (.3, -1.0), (.95, 4.2), (1.8, 3.5), (2.9, 4.0)), 'cp': cong(T, (.32, -1.2), (1.0, 4.8), (1.8, 3.6), (2.9, 4.4)),
            'up': cong(T, (1.05, 2.0), (1.85, 1.0), (2.9, 1.8)),
            'np': cong(T, (1.0, -2.0), (2.9, -2.0)), 'hp': cong(T, (.3, 2.5), (1.0, -7.0), (1.35, -5.0), (2.0, -6.0), (2.9, -5.5)),
            'hr': cong(T, (.4, -1.0), (1.1, 8.0), (2.0, 9.0), (2.9, 7.5)), 'hy': cong(T, (1.0, -2.0), (2.9, -1.0)),
            'raiseR': cong(T, (.9, 2.0), (1.8, 3.4), (2.6, 1.8))}
    tay = {'right': K((0, None), (.08, None), (.42, lay), (.88, doi(M, -.006, .012, .010)), (1.15, M), (1.90, doi(M, 0, .010, 0)),
                      (2.55, M), (2.95, doi(M, 0, .006, 0)), (3.55, None), (T, None)),
           'left': K((0, None), (1.0, ben('left', .020, .004, .018)), (2.9, ben('left', .018, .004, .014)), (T, None))}
    return dict(T=T, than=than, tay=tay, tre=.9,
                mat=mat(T, brow_surprised=[(.4, 0), (.95, .65), (2.9, .5), (3.3, 0)], surprised_eye=[(.5, 0), (1.0, .2), (2.9, .15), (3.3, 0)],
                        ou=[(.8, 0), (1.05, .2), (1.5, 0)], relaxed_mouth=[(.9, .7), (2.9, .9)], happy_mouth=[(.6, 0), (1.1, .14), (2.9, .12), (3.3, 0)], brow_happy=[(1.2, .8), (2.9, 1)],
                        blink=[(.45, 0), (.57, 1), (.75, 0), (2.10, 0), (2.22, 1), (2.40, 0)]),
                nhin=nhin(T, (.5, 0, 0), (2.9, 0, 0)))


CLIPS = {'lyra_tuck_hair': ven_toc, 'lyra_shy_bashful': ngai_ngung, 'lyra_think_curious': to_mo,
         'lyra_done': xong, 'lyra_confirm_ask': hoi}


def xoay_giay(clip, t, KQ):
    """Xoay mũi một bàn chân quanh mũi giày: (giây, xoay vào trong độ, nhấc gót độ)."""
    if 'giay_xoay' not in clip:
        return
    s, moc = clip['giay_xoay']
    yaw = curve([(a, b) for a, b, _ in moc], t)
    got = curve([(a, c) for a, _, c in moc], t)
    goc = R0[s + 'Toes'] - R0[s + 'Foot']
    xyz = []
    for N, y, g in zip(KQ, yaw, got):
        R = Rt.from_euler('YX', [y if s == 'right' else -y, g], degrees=True).as_matrix()
        xyz.append(goc - R @ goc)
    clip['buoc'] = {s: [[(float(a), float(v[i])) for a, v in zip(t, xyz)] for i in range(3)]}
    clip['_giay'] = (s, t, yaw if s == 'right' else -yaw, got)


# Tay phải dò bằng thước tay áo (do_ao) trên ba thân: đẩy khuỷu x, z; dời mốc x, y, z; dời z mốc chạm
# tóc; rồi (chỉ vén tóc) ngả ngón về thẳng đứng 0..1 và xoay lòng tay quanh ngón (độ) để khỏi phải bẻ khuỷu.
TRANH_AO = {'lyra_tuck_hair': (-.5, .6, .05, -.05, .0793, -.0022, .2763, -35),
            'lyra_think_curious': (-.1742, .177, -.0054, .0, .0317, .0044, .1432, 7.5),
            'lyra_confirm_ask': (-.2042, .053, -.0788, -.006, .0177, -.014)}


def tranh_ao(clip, ts):
    px, pz, wx, wy, wz, mz, nga, lat = (*ts, 0, 0)[:8]

    def doi_(sp, cham):
        if sp is None:
            return None
        a = sp['at']
        a = [a[0] + wx, a[1], a[2] + mz] if cham else [a[0] + wx, a[1] + wy, a[2] + wz]
        f = np.array(sp['f']) / np.linalg.norm(sp['f']) * (1 - nga) + np.array([.1, .95, -.2]) * nga
        f /= np.linalg.norm(f)
        p = Rt.from_rotvec(f * np.radians(lat)).apply(sp['p'])
        return dict(sp, at=a, f=f.tolist(), p=p.tolist(), pole=[sp['pole'][0] + px, sp['pole'][1], sp['pole'][2] + pz])
    clip['tay']['right'] = [(t, doi_(sp, sp is not None and sp.get('neo') == 'head')) for t, sp in clip['tay']['right']]
    clip['cham'] = [(s, (a0, a1, b0, b1, lambda u, f=f: doi_(f(u) if callable(f) else f, True)))
                    for s, (a0, a1, b0, b1, f) in clip.get('cham', [])]
    return clip


def dung_clip(ten):
    clip = CLIPS[ten]()
    if ten in TRANH_AO:
        clip = tranh_ao(clip, TRANH_AO[ten])
    t = np.arange(int(round(clip['T'] * FPS)) + 1) / FPS
    if 'giay_xoay' in clip:
        xoay_giay(clip, t, [None] * len(t))
    t, KQ, info = dung.dung(clip)
    if '_giay' in clip:
        s, _, yaw, got = clip['_giay']
        for N, y, g in zip(KQ, yaw, got):
            R = Rt.from_euler('YX', [y, g], degrees=True).as_matrix()
            goc = N.G[dung.cha[s + 'Foot']].T
            N.loc[s + 'Foot'] = goc @ R @ N.G[s + 'Foot']
    return clip, t, KQ, info


if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    dung.RA = os.environ.get('RA') or os.path.join(here, '../../liva-ui/public/animations/lyra')
    for ten in sys.argv[1:] or list(CLIPS):
        clip, t, KQ, info = dung_clip(ten)
        dung.ghi(ten, clip, t, KQ)
        subprocess.run(['node', os.path.join(here, 'chan_khop.mjs'), f'{dung.RA}/{ten}.vrma'], check=True)
        do = dung.so_do(ten, clip, t, KQ, info)
        print(ten, 'goc/frame', do['goc_doi_lon_nhat_1_60s'], do['xuong'], 'xuyen', do['xuyen_p99_cm'], 'chan', do['chan_xe_dich_cm'])
        print('  ik', info)
