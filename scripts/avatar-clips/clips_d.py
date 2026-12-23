"""Dựng lại ba clip theo thời tiết: lyra_rain_catch, lyra_warm_hands, lyra_fan_hot (đợt 23/12).
   VRM=<model.vrm> RA=<thư mục ra> python3 -B clips_d.py
Toạ độ như clips.py (x+ bên trái nhân vật, giữa người x = X0, cằm ≈ 1,37 m).
Ba tên này thay bản cũ trong clips.py (dung.py cũng đọc CLIPS_D)."""
import numpy as np
from scipy.spatial.transform import Rotation as Rt
from clips import CLIPS, K, nhip, mat, nhin, ng, S, guong, doi, ben, buong, MEM, XOE, THA, X0

# ---------- dáng ngón ----------
KHUM = ng(((14, 22, 14), (17, 27, 17), (21, 32, 20), (25, 36, 22)), x=(1, 0, -1, -2), c=(12, 18, 10, 12, 16))
KHUM_MO = ng(((6, 10, 6), (8, 14, 9), (11, 18, 12), (14, 22, 14)), x=(2, 0, -2, -4), c=(6, 20, 6, 8, 10))
RU = ng(((22, 34, 20), (28, 40, 24), (32, 44, 26), (36, 46, 28)), x=(2, 0, -2, -3), c=(14, 22, 12, 14, 18))
NHUM = ng(((34, 48, 28), (46, 58, 32), (54, 62, 34), (58, 62, 34)), x=(1, 0, -1, -2), c=(12, 26, 16, 22, 24))
QUAT_DUOI = ng(((3, 6, 4), (6, 10, 7), (10, 15, 10), (14, 20, 12)), x=(6, 2, -3, -8), c=(2, 20, 4, 6, 8))
QUAT_CONG = ng(((18, 26, 15), (24, 33, 19), (30, 39, 23), (36, 44, 26)), x=(3, 0, -2, -5), c=(8, 20, 8, 10, 14))


def gap_co(sp, do, **kw):
    """Gập cổ tay thêm `do` độ: hướng ngón nghiêng về phía lòng bàn tay."""
    f = np.array(sp['f'], float); f /= np.linalg.norm(f)
    p = np.array(sp['p'], float); p -= f * (f @ p); p /= np.linalg.norm(p)
    a = np.radians(do)
    s = dict(sp, f=list(np.cos(a) * f + np.sin(a) * p), p=list(-np.sin(a) * f + np.cos(a) * p))
    s.update(kw)
    return s


# ======================= HỨNG MƯA =======================
def hung_mua():
    T = 6.2
    # hai lòng tay ngửa, khum, sát nhau ngang bụng trên
    R = S([X0 - .046, 1.128, .272], [.26, .10, .96], [.46, .89, -.06], [-1, -.85, -.25], KHUM, diem='palm', phan=.62)
    L = guong(R)
    giua = S([X0 - .095, 1.085, .225], [.20, -.15, .97], [.70, .70, .10], [-1, -.6, -.35], MEM, diem='palm', phan=.6)
    lay_da = ben('right', .020, -.004, -.014)
    cao = doi(R, .004, .030, -.012)

    def tay(side, tre):
        a, m, x, c, ld = (R, giua, gap_co, cao, lay_da) if side == 'right' else (L, guong(giua), gap_co, guong(cao), ben('left', .020, -.004, -.014))
        s1 = 1 if side == 'left' else -1
        ru_vao = x(a, -16, ng=RU, at=[a['at'][0] + s1 * .020, a['at'][1] - .030, a['at'][2]])
        ru_ra = x(a, 12, ng=KHUM_MO, at=[a['at'][0] + s1 * .026, a['at'][1] - .004, a['at'][2]])
        return K((0, None), (.55 + tre, None), (.90 + tre, ld), (1.40 + tre, m), (2.00 + tre, a),
                 (2.45 + tre, doi(a, 0, -.011, .002)), (2.80 + tre, doi(a, 0, .002, 0, ng=KHUM_MO)),
                 (3.20 + tre, doi(a, 0, -.007, 0)), (3.85 + tre, c), (4.45 + tre, c), (4.85 + tre, a),
                 (5.05 + tre, ru_vao), (5.22 + tre, ru_ra), (5.40 + tre, ru_vao), (5.68 + tre * .5, S([X0 + s1 * .19, 1.010, .150], [s1 * .15, -.75, .65], [-s1 * .9, .1, .35], [s1, -.7, -.3], MEM, diem='palm', phan=.55)), (6.08 + tre * .4, None), (T, None))
    than = {'Py': nhip(T, (.25, -.006), (.8, .002), (2.1, -.004), (4.4, -.002), (5.2, -.006)),
            'Pz': nhip(T, (.9, -.004), (2.2, .012), (4.6, .010)),
            'Pq': nhip(T, (1.3, 1.6), (3.0, -1.6), (4.6, 1.0)),
            'sp': nhip(T, (.25, .8), (.9, -1.4), (2.2, 2.0), (3.2, 1.4), (4.1, .2), (4.9, 1.0)),
            'cp': nhip(T, (.28, 1.0), (.95, -1.8), (2.25, 2.2), (3.25, 1.6), (4.15, .2), (4.95, 1.2)),
            'np': nhip(T, (.22, 2.0), (.75, -6.0), (1.35, -6.5), (2.15, 7.0), (3.5, 8.0), (4.25, 1.0), (5.1, 4.0)),
            'hp': nhip(T, (.22, 3.0), (.80, -12.0), (1.30, -13.0), (2.20, 9.0), (2.55, 11.0), (3.50, 10.0), (4.25, -2.0), (4.7, 1.0), (5.2, 5.0)),
            'hr': nhip(T, (.9, -4.0), (1.5, -3.0), (2.5, 7.0), (3.6, 9.0), (4.35, 3.0), (5.0, -3.0)),
            'hy': nhip(T, (.9, 4.0), (2.3, -3.0), (3.4, -5.0), (4.4, 0)),
            'cy': nhip(T, (1.2, 1.5), (3.2, -1.5)),
            'raiseL': nhip(T, (.6, -1.0), (1.8, 3.0), (3.9, 2.4), (5.05, 3.0), (5.22, 1.0), (5.4, 2.8)),
            'raiseR': nhip(T, (.55, -1.0), (1.75, 3.2), (3.85, 2.6), (5.0, 3.0), (5.17, 1.0), (5.35, 2.8)),
            'fwdL': nhip(T, (1.9, 5.0), (4.9, 4.0)), 'fwdR': nhip(T, (1.85, 5.0), (4.9, 4.0))}
    return dict(T=T, than=than, tay={'right': tay('right', 0.0), 'left': tay('left', .07)}, tre=.7, co_tay=(46., 36.),
                mat=mat(T, surprised_eye=[(.3, 0), (.75, .85), (1.6, .7), (2.3, .15), (2.9, .4), (4.6, .25)],
                        brow_surprised=[(.3, 0), (.7, .9), (1.5, .7), (2.3, .1), (2.8, .35), (3.4, 0)],
                        surprised_mouth=[(.5, 0), (.95, .30), (1.5, .22), (2.0, 0)],
                        relaxed_mouth=[(.8, .4), (2.2, .7), (2.8, 1)],
                        brow_happy=[(2.2, .2), (2.9, 1), (5.2, 1)],
                        happy_eye=[(2.4, 0), (3.0, .25), (4.2, .2), (4.6, .55), (5.2, .4)],
                        blink_smile=[(3.6, 0), (4.3, .25), (4.6, .6), (5.0, .1)],
                        blink=[(0.20, 0), (0.30, 1), (0.46, 0), (1.70, 0), (1.80, 1), (1.96, 0), (3.55, 0), (3.66, 1), (3.82, 0), (5.45, 0), (5.56, 1), (5.72, 0)]),
                nhin=nhin(T, (.15, 0, -4), (.50, 6, 22), (.95, -4, 24), (1.35, 5, 20), (2.0, 2, -18), (2.6, -5, -20), (3.0, 5, -18), (3.55, -2, -19), (4.2, 0, 2), (4.8, 0, 0), (5.15, 0, -12), (5.6, 0, 0)))


# ======================= Ủ ẤM TAY =======================
def xoa_tay_am():
    T = 5.6
    # chụm trước miệng: hai lòng tay quay vào nhau, đầu ngón gần mũi
    hR = S([X0 - .028, 1.322, .190], [.30, .91, -.28], [.94, -.12, .32], [-1.1, -.9, .2], KHUM, diem='palm', phan=.6)
    hL = doi(guong(hR), .002, 0, 0)
    # xoa trước ngực
    xR = S([X0 - .012, 1.205, .272], [.42, .82, .38], [.99, -.12, -.10], [-1, -.85, -.20], MEM, diem='palm', phan=.6)
    xL = doi(guong(xR), .004, 0, 0)
    tr, tl = [(0, None), (.20, None)], [(0, None), (.26, None)]
    tr += [(.55, doi(xR, -.05, -.05, -.02)), (1.10, hR), (1.60, doi(hR, 0, .004, -.004)), (2.05, hR), (2.55, xR)]
    tl += [(.61, doi(xL, .05, -.05, -.02)), (1.16, hL), (1.66, doi(hL, 0, .004, -.004)), (2.11, hL), (2.60, xL)]
    for i, t in enumerate((2.72, 2.94, 3.16, 3.38, 3.60)):
        k = .030 if i % 2 == 0 else -.030
        tr.append((t, doi(xR, k * .42, k * .80, k * .43)))
        tl.append((t + .05, doi(xL, k * .42, -k * .80, -k * .43)))
    tr += [(3.85, xR), (4.35, doi(hR, 0, -.035, .040)), (4.75, doi(hR, 0, -.030, .036)), (5.50, None), (T, None)]
    tl += [(3.90, xL), (4.40, doi(hL, 0, -.035, .040)), (4.80, doi(hL, 0, -.030, .036)), (5.54, None), (T, None)]
    than = {'Py': nhip(T, (.3, -.008), (1.2, -.012), (2.2, -.004), (3.0, -.008), (4.5, -.010)),
            'Px': nhip(T, (1.4, .006), (2.9, -.006), (3.5, .006), (4.4, 0)),
            'Pq': nhip(T, (1.2, -2.0), (2.6, 1.6), (4.2, -1.0)),
            'sp': nhip(T, (.3, -.6), (1.1, 2.4), (2.1, 1.6), (2.8, 2.8), (3.9, 2.0), (4.5, 2.4)),
            'cp': nhip(T, (.32, -.8), (1.15, 3.0), (1.7, 3.8), (2.2, 1.6), (2.9, 3.0), (4.0, 2.0), (4.5, 3.0)),
            'np': nhip(T, (.35, -1.0), (1.15, 5.0), (1.8, 6.0), (2.3, 1.0), (3.0, 4.0), (4.4, 4.0)),
            'hp': nhip(T, (.30, -3.0), (1.15, 7.0), (1.80, 9.0), (2.30, -1.0), (2.90, 6.0), (3.9, 5.0), (4.45, 7.0), (5.1, -1.0)),
            'hr': nhip(T, (1.2, 3.0), (2.4, -3.0), (3.0, 4.0), (3.9, -2.0), (4.5, 6.0)),
            'hy': nhip(T, (1.4, -2.0), (2.6, 3.0), (3.9, 0), (4.04, -2.4), (4.18, 2.2), (4.32, -1.6), (4.5, 0)),
            'cr': nhip(T, (3.95, 0), (4.06, 1.4), (4.20, -1.4), (4.34, 1.0), (4.5, 0)),
            'raiseL': nhip(T, (.25, -1.0), (1.0, 3.6), (2.3, 2.4), (2.9, 3.6), (3.9, 2.8), (4.3, 3.9), (4.9, 3.0)),
            'raiseR': nhip(T, (.22, -1.0), (.95, 3.6), (2.25, 2.4), (2.85, 3.6), (3.85, 2.8), (4.25, 3.9), (4.85, 3.0)),
            'fwdL': nhip(T, (1.0, 7.0), (2.4, 5.0), (4.4, 7.0)), 'fwdR': nhip(T, (.95, 7.0), (2.35, 5.0), (4.35, 7.0))}
    return dict(T=T, than=than, tay={'right': tr, 'left': tl}, tre=.35, co_tay=(48., 38.),
                mat=mat(T, nghi=.4, brow_sad=[(.4, .8), (1.9, .85), (2.6, .55), (3.6, .3), (4.2, 0)],
                        ou=[(.95, 0), (1.22, .85), (1.62, .55), (1.82, .8), (2.10, 0)],
                        relaxed_eye=[(.9, 0), (1.3, .6), (1.95, .65), (2.4, 0), (3.95, 0), (4.3, .35), (4.8, 0)],
                        sad_mouth=[(.3, 0), (.6, .55), (.95, 0)],
                        relaxed_mouth=[(.6, 0), (2.4, 0), (3.0, 1)], happy_eye=[(2.6, 0), (3.2, .4), (4.3, .7), (5.0, .3)],
                        brow_happy=[(2.4, 0), (3.0, 1), (5.0, 1)],
                        blink_smile=[(4.2, 0), (4.6, .65), (5.05, 0)],
                        blink=[(0.48, 0), (0.58, 1), (0.74, 0), (2.34, 0), (2.44, 1), (2.60, 0), (3.88, 0), (3.98, 1), (4.14, 0)]),
                nhin=nhin(T, (.45, 0, 0), (.80, 0, -18), (1.9, 0, -16), (2.35, 3, -4), (2.8, -3, -18), (3.6, 0, -16), (4.1, 0, 0), (4.9, 0, 0)))


# ======================= QUẠT NÓNG =======================
def quat_nong():
    T = 5.6
    # tay phải quạt bên má, cách tóc và tai nghe; tay trái nhúm cổ áo kéo ra
    Q = S([X0 - .162, 1.385, .172], [.20, .96, .18], [.86, -.14, -.49], [-.9, -.9, .10], MEM, diem='palm', phan=.62)
    vao = gap_co(Q, 28, ng=QUAT_DUOI, at=[Q['at'][0] + .022, Q['at'][1] - .006, Q['at'][2] - .008])
    ra = gap_co(Q, -26, ng=QUAT_CONG, at=[Q['at'][0] - .018, Q['at'][1] + .006, Q['at'][2] + .008])
    duong = S([X0 - .215, 1.150, .210], [.15, .65, .75], [.90, .20, -.35], [-1, -.8, -.2], MEM, diem='palm', phan=.6)
    tr = [(0, None), (.20, None), (.45, ben('right', .016, -.004, -.010)), (.90, duong), (1.35, ra)]
    for t, sp in ((1.55, vao), (1.76, ra), (1.97, vao), (2.19, ra), (2.42, vao), (2.70, gap_co(Q, -8, ng=MEM)),
                  (3.15, Q), (3.45, ra), (3.66, vao), (3.89, ra), (4.13, vao), (4.45, Q)):
        tr.append((t, sp))
    tr += [(4.90, duong), (5.50, None), (T, None)]
    C = S([X0 + .062, 1.285, .140], [-.62, .76, -.18], [-.30, -.35, -.89], [1, -.95, .10], NHUM, diem='palm', phan=.55)
    keo = doi(C, .016, -.012, .034)
    duong_l = S([X0 + .150, 1.100, .180], [-.40, .50, .76], [-.60, -.15, -.78], [1, -.8, -.2], MEM, diem='palm', phan=.55)
    tl = [(0, None), (.55, None), (1.10, duong_l), (1.65, C), (2.10, keo), (2.45, C), (2.90, keo),
          (3.35, doi(C, .004, -.004, .008)), (3.95, keo), (4.40, C), (4.85, duong_l), (5.45, None), (T, None)]
    than = {'Py': nhip(T, (.3, -.004), (1.3, .002), (3.0, -.002), (4.2, .003), (4.75, -.014), (5.2, -.008)),
            'Px': nhip(T, (1.3, .012), (3.4, .014), (4.6, .004)),
            'Pr': nhip(T, (1.3, 1.6), (3.4, 1.8), (4.6, .6)),
            'sp': nhip(T, (.3, .8), (1.3, -1.2), (3.0, -.8), (4.3, -2.0), (4.8, 2.8), (5.2, 1.0)),
            'cp': nhip(T, (.32, 1.0), (1.35, -1.6), (3.05, -1.0), (4.35, -2.6), (4.85, 3.4), (5.25, 1.2)),
            'cr': nhip(T, (1.4, -1.4), (3.4, -1.2)),
            'np': nhip(T, (1.3, -3.0), (3.0, -2.0), (4.35, -4.0), (4.85, 4.0)),
            'hp': nhip(T, (.3, 2.0), (1.3, -6.0), (2.0, -4.0), (3.1, -6.5), (4.30, -7.0), (4.85, 7.0), (5.3, 1.0)),
            'hr': nhip(T, (.5, 1.0), (1.4, -7.0), (2.6, -8.0), (3.5, -5.0), (4.3, -6.0), (4.9, 4.0)),
            'hy': nhip(T, (1.4, 4.0), (2.7, 2.0), (3.6, 5.0), (4.9, -2.0)),
            'raiseL': nhip(T, (1.2, 2.0), (3.9, 1.8), (4.35, 3.6), (4.85, -2.0), (5.3, -.6)),
            'raiseR': nhip(T, (1.1, 3.6), (3.9, 3.2), (4.35, 3.9), (4.85, -2.0), (5.3, -.6)),
            'fwdL': nhip(T, (1.6, 5.0), (4.4, 4.0))}
    return dict(T=T, than=than, tay={'right': tr, 'left': tl}, tre=.6, co_tay=(50., 40.),
                mat=mat(T, nghi=.35, relaxed_eye=[(.5, 0), (1.3, .65), (2.6, .55), (3.6, .72), (4.4, .8), (5.0, .3)],
                        brow_sad=[(.5, 0), (1.2, .5), (4.2, .55), (4.9, .2)],
                        aa=[(1.0, 0), (1.4, .14), (2.5, .10), (3.0, 0)],
                        ou=[(4.35, 0), (4.62, .8), (4.95, .45), (5.2, 0)],
                        relaxed_mouth=[(.8, .2), (4.6, .2), (5.2, .9)],
                        blink=[(0.40, 0), (0.50, 1), (0.66, 0), (1.15, 0), (1.5, .42), (2.45, .42), (2.66, 1), (2.90, .38), (4.05, .48), (4.55, .3), (4.72, 1), (4.95, 1), (5.15, 0)]),
                nhin=nhin(T, (.4, 0, 0), (1.0, -10, 2), (1.6, 4, 8), (2.9, 2, 7), (3.5, -6, 10), (4.3, 0, 8), (4.85, 0, -10), (5.3, 0, 0)))


def _ngang(clip, do=15):
    """Mọi dáng tay của clip giữ cổ tay bẻ ngang trong `do` độ."""
    for keys in clip['tay'].values():
        for i, (tk, sp) in enumerate(keys):
            if sp is not None:
                keys[i] = (tk, dict(sp, ngang=do))
    return clip


CLIPS_D = {'lyra_rain_catch': _ngang(hung_mua()), 'lyra_warm_hands': _ngang(xoa_tay_am()), 'lyra_fan_hot': _ngang(quat_nong())}


# ---------- kẹp khớp và đo ----------
def _mem(x, tran, goi=5.):
    """Kẹp mềm: giữ nguyên tới tran - goi, rồi tiệm cận tran."""
    d = abs(x) - (tran - goi)
    return x if d <= 0 else np.sign(x) * (tran - goi + goi * np.tanh(d / goi))


def goc_co_tay(s, m):
    """(bẻ ngang, gập, xoắn) của bàn tay so với cẳng tay, công thức như avatarArmLimits.ts."""
    s1 = 1 if s == 'left' else -1
    d = m @ np.array([s1, 0, 0.])
    q = Rt.from_matrix(m).as_quat()
    xoan = (np.degrees(2 * np.arctan2(q[0], q[3])) + 180) % 360 - 180
    return (np.degrees(np.arcsin(np.clip(d[2], -1, 1))), np.degrees(np.arctan2(-d[1], d[0] * s1)), xoan)


def kep(KQ):
    """Đưa cổ tay vào trong giới hạn; phần xoắn thừa chuyển sang cẳng tay."""
    rx = lambda a: Rt.from_euler('x', a, degrees=True).as_matrix()
    for N in KQ:
        for s in ('left', 'right'):
            s1 = 1 if s == 'left' else -1
            h = N.loc[s + 'Hand']
            be, gap, xo = goc_co_tay(s, h)
            xo2 = _mem(xo, 23.)
            be, gap = np.radians(_mem(be, 19.)), np.radians(_mem(gap, 56.))
            d = np.array([s1 * np.cos(be) * np.cos(gap), -np.cos(be) * np.sin(gap), np.sin(be)])
            a = np.array([s1, 0, 0.])
            truc = np.cross(a, d); n = np.linalg.norm(truc)
            xoay = np.eye(3) if n < 1e-9 else Rt.from_rotvec(truc / n * np.arctan2(n, a @ d)).as_matrix()
            moi = xoay @ rx(xo2)
            duoi = N.loc[s + 'LowerArm'] @ rx(xo - xo2)
            q = Rt.from_matrix(duoi).as_quat()
            sap = (np.degrees(2 * np.arctan2(q[0], q[3])) + 180) % 360 - 180
            N.loc[s + 'LowerArm'] = duoi @ rx(_mem(sap, 84., 4.) - sap)
            # ngón đi theo bàn tay nên không cần sửa thêm
            N.loc[s + 'Hand'] = moi


def do_khop(KQ):
    out = {'be_ngang': 0, 'gap': 0, 'xoan': 0, 'cang_tay': 0, 'khuyu': 0}
    for N in KQ:
        for s in ('left', 'right'):
            s1 = 1 if s == 'left' else -1
            be, gap, xo = goc_co_tay(s, N.loc[s + 'Hand'])
            q = Rt.from_matrix(N.loc[s + 'LowerArm']).as_quat()
            sap = (np.degrees(2 * np.arctan2(q[0], q[3])) + 180) % 360 - 180
            d = N.loc[s + 'LowerArm'] @ np.array([s1, 0, 0.])
            khuyu = np.degrees(np.arccos(np.clip(d[0] * s1, -1, 1)))
            for k, v in (('be_ngang', be), ('gap', gap), ('xoan', xo), ('cang_tay', sap), ('khuyu', khuyu)):
                out[k] = max(out[k], abs(v))
    return {k: round(float(v), 1) for k, v in out.items()}


if __name__ == '__main__':
    from dung import dung, ghi, so_do, FPS, thu
    for ten, clip in CLIPS_D.items():
        t, KQ, info = dung(clip)
        truoc = do_khop(KQ)
        kep(KQ)
        ghi(ten, clip, t, KQ)
        r = so_do(ten, clip, t, KQ, info)
        # độ gãy vận tốc: góc giữa hai bước liên tiếp đổi nhiều nhất (độ mỗi khung^2)
        gay = (0, '')
        for b in thu:
            if not all(b in N.loc for N in KQ):
                continue
            q = Rt.from_matrix(np.array([N.loc[b] for N in KQ]))
            v = (q[:-1].inv() * q[1:]).as_rotvec()
            a = float(np.degrees(np.linalg.norm(np.diff(v, axis=0), axis=1)).max())
            gay = max(gay, (round(a, 2), b))
        print(ten, 'T', clip['T'], 'khop truoc kep', truoc, '\n   sau kep', do_khop(KQ), '\n   gia toc goc max', gay,
              'xuyen', r['xuyen_p99_cm'], 'nen', r['xuyen_nen_idle_cm'])
        print('   ik (tay, giay, hut mm, xoan):', [x for x in info if abs(x[2]) > 4 or abs(x[3]) > 90])
