#!/usr/bin/env python3
"""Động tác tại chỗ lúc rảnh (đợt 23/12). Dựng trên thư viện của `dung.py`, không sửa clip cũ.
   VRM=<mhjrt10.vrm> RA=../../liva-ui/public/animations/lyra python3 -B clips_c.py [tên...]
   In số đo từng clip: góc cổ tay, cẳng tay, khuỷu, đổi vận tốc tay, trượt chân, độ lún."""
import sys

import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation as Rt

import dung
from dung import N0, R0, NEN, L, cha
from clips import X0, MEM, XOE, THA, S, K, ben, doi, guong, mat, nhin, nhip, ng

# Khung xương ghi trong tệp là khung của chính thân dựng: app đọc nó để đặt lại bàn tay trên thân khác
# (avatarHandRetarget.readVrmaRig) mà không cần thêm tên vào danh sách AUTHORED_ON_REFERENCE.
dung.RG = {b: R0[b] for b in L.thu}
dung.KH = 1.0
# Hông đi trước, mỗi khớp ra tới ngón trễ thêm 40-60 ms.
dung.TRE.update(UpperArm=.05, LowerArm=.10, Hand=.15, Proximal=.20, Intermediate=.25, Distal=.29, Metacarpal=.20)


# ---------- chân: thêm nhón gót, xoay mũi, hướng gối ----------
def chan(N, s, lech=None):
    """lech = (dx, dy, dz, nhón độ, xoay độ, gối vào trong): dời, xoay quanh mũi bàn chân; gối giữ phía đang gập
    rồi nghiêng dần theo `gối` (0..1) về hướng trước, khép vào giữa."""
    up, lo, ft, toe = s + 'UpperLeg', s + 'LowerLeg', s + 'Foot', s + 'Toes'
    v = np.zeros(6)
    if lech is not None:
        v[:len(lech)] = lech
    s1 = 1 if s == 'left' else -1
    mui = N0.p[toe]
    Q = L.ry(np.radians(v[4])) @ L.rx(np.radians(v[3]))
    A = mui + Q @ (N0.p[ft] - mui) + v[:3]
    H = N.p[up]
    K0, A0 = N.p[lo].copy(), N.p[ft].copy()
    Gu0, Gl0 = N.G[up], N.G[lo]
    l1, l2 = np.linalg.norm(K0 - H), np.linalg.norm(A0 - K0)
    d = A - H
    D = np.linalg.norm(d)
    D2 = min(D, (l1 + l2) * .99999)
    u = d / D
    x = (l1 * l1 - l2 * l2 + D2 * D2) / (2 * D2)
    p = dung.n_((K0 - H) - u * (u @ (K0 - H)))
    if v[5]:
        w = L.ry(np.radians(v[4])) @ np.array([-s1 * .34, 0, 1.])
        p = dung.n_(p * (1 - min(v[5], 1)) + dung.n_(w - u * (u @ w)) * min(v[5], 1))
    K = H + u * x + p * np.sqrt(max(l1 * l1 - x * x, 0))
    Gu = dung.quay_ve(K0 - H, K - H) @ Gu0
    Gl = dung.quay_ve(A0 - K0, H + u * D2 - K) @ Gl0
    if v[5]:  # xoay quanh trục xương cho bản lề gối nằm đúng mặt phẳng gập
        def van(G, truc, huong):
            ngang = G @ N0.G[up].T @ np.array([1., 0, 0])
            a = dung.n_(truc)
            muon = np.cross(a, huong)
            muon *= np.sign(muon @ ngang) or 1
            g = dung.n_(ngang - a * (a @ ngang))
            m = dung.n_(muon - a * (a @ muon))
            goc = np.arctan2(np.cross(g, m) @ a, g @ m) * min(v[5], 1)
            return Rt.from_rotvec(a * goc).as_matrix() @ G
        pg = dung.n_(p)
        Gu = van(Gu, K - H, pg)
        Gl = van(Gl, H + u * D2 - K, pg)
    N.dat(up, Gu)
    N.dat(lo, Gl)
    N.dat(ft, Q @ N0.G[ft])
    if toe in NEN:  # mũi giày giữ phẳng trên cỏ khi nhón
        N.dat(toe, L.ry(np.radians(v[4])) @ L.rx(np.radians(v[3] * .25)) @ N0.G[toe])
    return D - D2


dung.chan = chan


# ---------- cổ tay trong giới hạn người ----------
def mem_kep(v, tran, goi=5.):
    d = tran - goi
    return v if abs(v) <= d else np.sign(v) * (d + goi * np.tanh((abs(v) - d) / goi))


def goc_tay(s1, hand):
    """(bẻ ngang, gập, xoắn) độ của bàn tay so với cẳng tay, như avatarArmLimits.wristAngles."""
    d = hand.apply([s1, 0, 0])
    a = hand.as_quat()
    tw = (np.degrees(2 * np.arctan2(a[0], a[3])) + 180) % 360 - 180
    return np.degrees(np.arcsin(np.clip(d[2], -1, 1))), np.degrees(np.arctan2(-d[1], d[0] * s1)), tw


def quay_tay(s1, be, gap, xoan):
    a, f = np.radians(be), np.radians(gap)
    d = np.array([s1 * np.cos(a) * np.cos(f), -np.cos(a) * np.sin(f), np.sin(a)])
    return Rt.from_matrix(dung.quay_ve(np.array([s1, 0, 0.]), d)) * Rt.from_euler('x', xoan, degrees=True)


def trong_gioi_han(s1, lo, hand):
    """Chuyển xoắn thừa sang cẳng tay (hướng bàn tay giữ nguyên) rồi kẹp mềm cổ tay."""
    be, gap, tw = goc_tay(s1, hand)
    du = tw - mem_kep(tw, 22)
    a = lo.as_quat()
    san = (np.degrees(2 * np.arctan2(a[0], a[3])) + 180) % 360 - 180
    du = mem_kep(san + du, 82) - san
    lo = lo * Rt.from_euler('x', du, degrees=True)
    hand = Rt.from_euler('x', -du, degrees=True) * hand
    be, gap, tw = goc_tay(s1, hand)
    return lo, quay_tay(s1, mem_kep(be, 19), mem_kep(gap, 55), mem_kep(tw, 24))


_giai = dung.giai


def giai(N, s, sp):
    """Giải tay rồi xoay dần hướng bàn tay về thế cổ tay chịu được, chỗ chạm giữ nguyên."""
    s1 = 1 if s == 'left' else -1
    an = sp.get('neo', 'upperChest')
    D = N.G[an] @ N0.G[an].T
    sp = dict(sp)
    for _ in range(14):
        out = _giai(N, s, sp)
        up = N.G[cha[s + 'UpperArm']] @ out[s + 'UpperArm']
        lo, hand = Rt.from_matrix(out[s + 'LowerArm']), Rt.from_matrix(out[s + 'Hand'])
        lo2, hand2 = trong_gioi_han(s1, lo, hand)
        muon = up @ (lo2 * hand2).as_matrix()
        hien = up @ (lo * hand).as_matrix()
        if np.linalg.norm(Rt.from_matrix(hien.T @ muon).as_rotvec()) < .03:
            break
        sp['f'] = list(D.T @ muon @ np.array([s1, 0, 0.]))
        sp['p'] = list(D.T @ muon @ np.array([0, -1., 0]))
    out[s + 'LowerArm'], out[s + 'Hand'] = lo2.as_matrix(), hand2.as_matrix()
    return out


dung.giai = giai


def kep_clip(KQ):
    """Sau nội suy: góc nào còn vượt (giữa hai mốc) thì kẹp nốt."""
    for N in KQ:
        for s, s1 in (('left', 1), ('right', -1)):
            lo, hand = trong_gioi_han(s1, Rt.from_matrix(N.loc[s + 'LowerArm']), Rt.from_matrix(N.loc[s + 'Hand']))
            N.loc[s + 'LowerArm'], N.loc[s + 'Hand'] = lo.as_matrix(), hand.as_matrix()
            N.dat(s + 'LowerArm', N.G[s + 'UpperArm'] @ lo.as_matrix())
            N.dat(s + 'Hand', N.G[s + 'LowerArm'] @ hand.as_matrix())


# App đặt lại tay theo thân nên xoắn bàn tay trên Taygeta, 0.2.5 lớn hơn trên thân dựng tới 20°.
# Trần riêng (độ) cho những tay vượt 25° sau khi đặt lại; phần dư dồn lên cẳng tay, hướng bàn tay giữ nguyên.
TRAN_XOAN = {
    'lyra_idle_music': {'left': 3},
    'lyra_idle_music_neck': {'left': 1},
    'lyra_idle_neck_roll': {'right': 9},
    'lyra_idle_check_hand': {'right': 16},
}


def don_xoan(ten, KQ):
    for s, tran in TRAN_XOAN.get(ten, {}).items():
        for N in KQ:
            lo, hand = Rt.from_matrix(N.loc[s + 'LowerArm']), Rt.from_matrix(N.loc[s + 'Hand'])
            q = hand.as_quat()
            goc = (np.degrees(2 * np.arctan2(q[0], q[3])) + 180) % 360 - 180
            q = lo.as_quat()
            cang = (np.degrees(2 * np.arctan2(q[0], q[3])) + 180) % 360 - 180
            # Cẳng tay không quá 84° (giới hạn sấp ngửa của app là 85°).
            du = Rt.from_euler('x', np.clip(cang + goc - np.clip(goc, -tran, tran), -max(84, abs(cang)), max(84, abs(cang))) - cang, degrees=True)
            lo, hand = lo * du, du.inv() * hand
            N.loc[s + 'LowerArm'], N.loc[s + 'Hand'] = lo.as_matrix(), hand.as_matrix()
            N.dat(s + 'LowerArm', N.G[s + 'UpperArm'] @ lo.as_matrix())
            N.dat(s + 'Hand', N.G[s + 'LowerArm'] @ hand.as_matrix())


# ---------- đường cong ----------
def muot(a, b, x):
    x = np.clip((x - a) / (b - a), 0, 1)
    return x * x * x * (x * (6 * x - 15) + 10)


def ham(T, f, buoc=1 / 15):
    """Lấy mẫu một hàm thành mốc (giây, giá trị) để `curve` nội suy."""
    ts = np.linspace(0, T, int(round(T / buoc)) + 1)
    return [(float(t), float(f(t))) for t in ts]


def cua(t, vao0, vao1, ra0, ra1):
    return muot(vao0, vao1, t) * (1 - muot(ra0, ra1, t))


def K(*moc):
    return list(moc)


def cong(T, *moc):
    """Kênh thân: 0 ở hai đầu clip."""
    return [(0, 0)] + list(moc) + [(T, 0)]


def mem(T, f, vao=(0, .7), ra=1.0):
    """Hàm dao động có bao vào/ra mềm, bằng 0 ở hai đầu clip."""
    return ham(T, lambda t: f(t) * cua(t, vao[0], vao[1], T - ra, T - .1))


# ---------- dáng ngón ----------
CHAM = ng(((8, 14, 8), (16, 22, 14), (28, 34, 20), (38, 42, 24)), x=(5, 1, -3, -8), c=(6, 22, 6, 8, 10))
DAN = ng(((34, 46, 26), (44, 54, 30), (50, 58, 32), (54, 58, 32)), x=(1, 0, -1, -3), c=(10, 24, 14, 16, 18))
NHIP = ng(((18, 28, 16), (30, 40, 22), (40, 48, 26), (48, 52, 28)), x=(4, 0, -3, -7), c=(8, 18, 8, 12, 14))


# =====================================================================================
def nghe_nhac(o_co=False):
    """Một tay đỡ tai nghe (trên tai, hoặc ở cổ với model đeo tai nghe ở cổ), nhún gối, gật đầu theo nhịp."""
    T = 7.6
    nhip_ = 100 / 60  # nhịp mỗi giây
    w = lambda t: 2 * np.pi * nhip_ * (t - 1.25)
    nhun = lambda t: (1 - np.cos(w(t))) / 2          # 0 ở đỉnh, 1 lúc chùng gối
    than = {
        'Py': mem(T, lambda t: -.020 * nhun(t) - .002, (.7, 1.5), 1.3),
        'Px': mem(T, lambda t: .018 * np.sin(w(t) / 2), (.7, 1.6), 1.4),
        'Pr': mem(T, lambda t: 2.4 * np.sin(w(t) / 2), (.7, 1.6), 1.4),
        'Pq': mem(T, lambda t: -2.6 * np.sin(w(t) / 2 + .4), (.8, 1.7), 1.4),
        'sr': mem(T, lambda t: -1.0 * np.sin(w(t) / 2 - .35), (.8, 1.7), 1.3),
        'cr': mem(T, lambda t: -1.4 * np.sin(w(t) / 2 - .55), (.8, 1.7), 1.3),
        'cp': mem(T, lambda t: 1.3 * nhun(t - .06) - .6, (.6, 1.5), 1.2),
        'cy': mem(T, lambda t: -3.0 + 2.0 * np.sin(w(t) / 2 - .6), (.4, 1.4), 1.3),
        'np': mem(T, lambda t: 3.6 * nhun(t - .09) - 1.4, (.8, 1.6), 1.2),
        'hp': mem(T, lambda t: 6.8 * nhun(t - .13) - 2.6, (.8, 1.6), 1.2),
        'hr': mem(T, lambda t: -6.5 + 3.4 * np.sin(w(t) / 2 - .9), (.5, 1.5), 1.4),
        'hy': mem(T, lambda t: -3.0 * np.sin(w(t) / 2 - .5), (.8, 1.8), 1.4),
        'raiseL': mem(T, lambda t: 2.2 * nhun(t - .10) + 1.2 * np.sin(w(t) / 2), (.8, 1.6), 1.2),
        'raiseR': mem(T, lambda t: 1.4 * nhun(t - .10), (.8, 1.6), 1.2),
    }
    if o_co:
        than['hr'] = mem(T, lambda t: -5.0 + 3.4 * np.sin(w(t) / 2 - .9), (.5, 1.5), 1.4)
        TAI = S([-.052, 1.268, .100], [.62, .74, -.26], [.42, -.28, -.86], [-.9, -1, .25], CHAM, 'upperChest', 'palm', .6)
        GAN = S([-.085, 1.250, .165], [.55, .78, -.10], [.45, -.20, -.87], [-.9, -1, .2], XOE, 'upperChest', 'palm', .6)
        NUA = S([-.185, 1.080, .175], [.35, .80, .45], [.85, -.15, -.45], [-.9, -1, 0], THA)
    else:
        TAI = S([-.093, 1.435, .035], [.10, .62, -.78], [.95, -.20, -.04], [-1, -.55, .50], CHAM, 'head', 'palm', .62)
        GAN = S([-.150, 1.420, .085], [.15, .75, -.62], [.88, -.20, -.40], [-1, -.60, .45], XOE, 'head', 'palm', .62)
        NUA = S([-.225, 1.160, .185], [.20, .90, .35], [.80, -.15, -.55], [-1, -.9, .05], THA)

    def T_(u):
        """Đầu ngón gõ nhẹ lên tai nghe theo nhịp."""
        s = dict(TAI)
        s['ng'] = ng(tuple((a + 10 * nhun(u - .15) * (i < 2), b + 6 * nhun(u - .15) * (i < 2), c)
                           for i, (a, b, c) in enumerate(CHAM['g'])), x=CHAM['x'], c=CHAM['c'])
        return s

    moc = [(1.25 + k / nhip_ / 2) for k in range(int((5.55 - 1.25) * nhip_ * 2) + 1)]
    phai = [(0, None), (.12, None), (.62, NUA), (.98, GAN)] + [(u, T_(u)) for u in moc] + \
           [(6.05, GAN), (6.45, NUA), (7.20, None), (T, None)]

    def vay(b):
        """Hai ngón trỏ, giữa vẫy theo nhịp."""
        g = [(a - 22 * (i < 2) * (1 - b) + 16 * (i < 2) * b, q - 26 * (i < 2) * (1 - b) + 16 * (i < 2) * b, c)
             for i, (a, q, c) in enumerate(NHIP['g'])]
        return ng(tuple(g), x=NHIP['x'], c=NHIP['c'])

    def trai_(u):
        """Tay kia buông hờ cách hông, đung đưa theo nhịp, ngón búng nhẹ."""
        b = nhun(u - .12)
        s = np.sin(w(u - .1) / 2)
        return S([.300 + .022 * s, .915 + .050 * b, .100 + .045 * s], [.45, -.70 + .25 * b, .55],
                 [-.45, -.45, -.30 - .2 * b], [.7, -.15, -1], vay(b), 'hips', 'palm', .5)

    trai = [(0, None), (.30, None)] + [(u, trai_(u)) for u in moc[:-1]] + [(6.30, S([.285, .905, .075], [.15, -.93, .3], [-.95, -.2, -.15], [.6, -.1, -1], MEM, 'hips', 'palm', .5)), (7.15, None), (T, None)]
    return dict(
        T=T, than=than, tay={'right': phai, 'left': trai},
        mat=mat(T, relaxed_eye=[(.7, 0), (1.5, .72), (3.2, .80), (3.7, .25), (4.1, .25), (4.6, .78), (5.8, .7), (6.5, 0)],
                blink_smile=[(1.3, 0), (1.9, .30), (3.3, .30), (3.8, .62), (4.3, .55), (4.8, .25), (5.9, .2), (6.6, 0)],
                brow_happy=[(1.0, .8), (6.0, 1.0)], relaxed_mouth=[(1.2, 1.0), (6.2, 1.0)],
                blink=[(.30, 0), (.42, 1), (.62, 0), (6.65, 0), (6.77, 1), (6.97, 0)]),
        nhin=nhin(T, (.30, 0, 0), (.55, -14, -4), (1.2, 0, -5), (3.4, 0, -4), (3.9, 2, 2), (5.6, 0, -4), (6.3, 0, 0)))


def nhac_co():
    return doi_ben(nghe_nhac(o_co=True))


def nhac_tai():
    return doi_ben(nghe_nhac())


def go_got(c):
    """Gót chân phải nhịp rất nhẹ theo bài."""
    T = c['T']
    zero = [(0, 0), (T, 0)]
    nhac = mem(T, lambda t: 11.0 * (1 - np.cos(2 * np.pi * 100 / 60 * (t - 1.25))) / 2, (1.0, 1.7), 1.3)
    return dict(c, buoc={'right': [zero, zero, zero, nhac]})


def doi_ben(c):
    """Soi gương cả clip: tai nghe của model hiện rõ ở bên trái nhân vật."""
    lat = lambda k: [(t, -v) for t, v in k]
    than = {k: (lat(v) if k in ('Pq', 'Pr', 'sy', 'sr', 'cy', 'cr', 'uy', 'ur', 'ny', 'nr', 'hy', 'hr', 'Px') else v)
            for k, v in c['than'].items()}
    doi = {'raiseL': 'raiseR', 'raiseR': 'raiseL', 'fwdL': 'fwdR', 'fwdR': 'fwdL'}
    than = {doi.get(k, k): v for k, v in than.items()}

    def soi(sp):
        if sp is None:
            return None
        if sp.get('ng') is None and sp.get('diem') == 'wrist':
            raise ValueError('dáng buông phải dựng lại theo bên mới')
        return guong(sp)
    tay = {('left' if s == 'right' else 'right'): [(t, soi(sp)) for t, sp in k] for s, k in c['tay'].items()}
    nhin_ = [(t, -y, p) for t, y, p in c['nhin']]
    return dict(c, than=than, tay=tay, nhin=nhin_)


def chap_lung():
    """Hai tay chắp sau lưng, đung đưa, nhón gót một nhịp, nghiêng đầu nhìn người dùng."""
    T = 8.4
    f = 1 / 3.1
    w = lambda t: 2 * np.pi * f * (t - .9)
    sw = lambda t: np.sin(w(t)) * cua(t, .5, 1.4, 6.6, 7.8)
    nhon = lambda t: cua(t, 4.70, 5.20, 5.55, 6.05)   # nhón gót một nhịp
    da = lambda t: cua(t, 4.25, 4.60, 4.70, 5.00)     # lấy đà: chùng gối
    than = {
        'Px': ham(T, lambda t: .030 * sw(t)),
        'Py': ham(T, lambda t: -.011 * cua(t, .3, .9, 6.9, 7.9) - .016 * abs(sw(t)) - .016 * da(t) + .038 * nhon(t) - .014 * cua(t, 5.85, 6.15, 6.2, 6.6)),
        'Pz': ham(T, lambda t: .012 * nhon(t)),
        'Pr': ham(T, lambda t: 3.2 * sw(t)),
        'Pq': ham(T, lambda t: -4.5 * sw(t - .22)),
        'Pp': ham(T, lambda t: -1.0 * nhon(t)),
        'sr': ham(T, lambda t: -1.6 * sw(t - .08)),
        'cr': ham(T, lambda t: -2.2 * sw(t - .16)),
        'cy': ham(T, lambda t: -5.0 * sw(t - .26)),
        'cp': ham(T, lambda t: -2.6 * cua(t, .5, 1.5, 6.7, 7.9) - 1.6 * nhon(t - .08) + 1.6 * da(t)),
        'up': ham(T, lambda t: -1.6 * cua(t, .6, 1.6, 6.7, 7.9)),
        'nr': ham(T, lambda t: 2.0 * sw(t - .30)),
        'hr': cong(T, (.8, -1.5), (1.65, 9.5), (2.45, 7.0), (3.20, -8.0), (3.95, -6.0), (4.75, 2.0), (5.35, 12.0), (6.25, 10.0), (7.3, 1.0)),
        'hy': cong(T, (1.0, 3.0), (1.8, -6.0), (3.3, 6.0), (4.2, 3.0), (5.4, -5.0), (6.5, -3.0), (7.5, 0)),
        'hp': cong(T, (.6, 2.5), (1.7, -1.5), (3.2, -1.0), (4.55, 4.0), (5.35, -5.0), (6.3, -2.0), (7.0, 2.0)),
        'raiseL': ham(T, lambda t: -1.5 * cua(t, .5, 1.5, 6.7, 7.9) + 3.5 * nhon(t - .05)),
        'raiseR': ham(T, lambda t: -1.5 * cua(t, .5, 1.5, 6.7, 7.9) + 3.5 * nhon(t - .05)),
    }
    goc = [0, 0, 0]
    pitch = ham(T, lambda t: 17 * nhon(t - .04))
    zero = [(0, 0), (T, 0)]
    buoc = {s: [zero, zero, zero, pitch] for s in ('left', 'right')}
    # tay: vòng ra sau qua bên hông, phải nắm nhẹ cổ tay trái
    TR = S([.092, .975, -.180], [-.72, -.68, .12], [-.08, -.10, -1], [.28, .05, -1], THA, 'hips', 'palm', .55)
    PH = S([.004, .985, -.190], [.86, -.48, .10], [.10, -.05, -1], [-.28, .05, -1], DAN, 'hips', 'palm', .55)
    VT = S([.270, .920, -.100], [.15, -.90, -.40], [-.75, -.15, -.62], [.35, .1, -1], THA, 'hips', 'palm', .5)
    VP = S([-.180, .920, -.100], [-.15, -.90, -.40], [.75, -.15, -.62], [-.35, .1, -1], THA, 'hips', 'palm', .5)

    def lac(sp, k):
        """Hai tay chắp đung đưa theo hông, lệch nhau nửa nhịp."""
        return lambda u: dict(sp, at=[sp['at'][0] - .014 * sw(u - .2), sp['at'][1] + .006 * k * sw(u - .3) + .014 * nhon(u - .1), sp['at'][2]])

    ts = [1.45, 2.2, 3.0, 3.8, 4.6, 5.35, 6.1, 6.7]
    trai = [(0, None), (.10, None), (.62, VT)] + [(u, lac(TR, 1)(u)) for u in ts] + [(7.35, VT), (8.05, None), (T, None)]
    phai = [(0, None), (.22, None), (.78, VP)] + [(u + .06, lac(PH, -1)(u)) for u in ts] + [(7.42, VP), (8.10, None), (T, None)]
    return dict(
        T=T, than=than, tay={'left': trai, 'right': phai}, buoc=buoc,
        mat=mat(T, brow_surprised=[(4.3, 0), (4.9, .5), (5.8, 0)],
                blink_smile=[(1.2, 0), (1.8, .34), (2.6, .2), (3.0, 0), (5.0, 0), (5.45, .9), (6.3, .85), (6.9, 0)],
                relaxed_mouth=[(1.0, 1.0), (7.0, 1.0)], brow_happy=[(1.2, 1.0), (6.8, 1.0)], happy_eye=[(1.0, .4), (6.8, .4)],
                blink=[(.55, 0), (.67, 1), (.87, 0), (2.85, 0), (2.97, 1), (3.17, 0), (7.45, 0), (7.57, 1), (7.77, 0)]))


def ve_mui_giay():
    """Nhìn xuống, mũi giày phải vẽ hai vòng nhỏ trên cỏ rồi ngẩng lên cười."""
    T = 7.8
    ve = lambda t: cua(t, .75, 1.55, 5.0, 5.75)        # chân đưa ra
    vong = lambda t: 2 * np.pi * muot(1.7, 4.5, t) * 1.25
    r = lambda t: cua(t, 1.45, 1.95, 4.45, 4.85)
    nhac = lambda t: cua(t, .70, 1.05, 1.10, 1.55) + cua(t, 4.95, 5.35, 5.40, 5.85)   # nhấc chân khi đưa ra, rút về
    # Đưa chân ra ít và nhón vừa: ủng không có xương mũi chân, vươn xa kèm nhón sâu thì ống chân với ủng
    # thẳng một đường, trông như chân bị kéo dài. Mũi giày lướt cách nền 12 mm (cỏ che) để app giữ chân
    # ở trạng thái đang nhấc suốt lúc vẽ.
    buoc = {
        'right': [ham(T, lambda t: -.018 * ve(t) + .020 * r(t) * np.sin(vong(t))),
                  ham(T, lambda t: .030 * nhac(t) + .012 * ve(t)),
                  ham(T, lambda t: .055 * ve(t) + .016 * r(t) * np.cos(vong(t))),
                  ham(T, lambda t: 28 * ve(t)),
                  ham(T, lambda t: -7 * ve(t) + 5 * r(t) * np.sin(vong(t) + .5))],
    }
    cui = lambda t: cua(t, .45, 1.45, 4.75, 5.75)
    lan = lambda t: r(t) * np.sin(vong(t))
    than = {
        'Px': ham(T, lambda t: .024 * cua(t, .35, 1.15, 5.3, 6.4) + .005 * lan(t - .1)),
        'Py': ham(T, lambda t: -.020 * cua(t, .5, 1.3, 5.2, 6.2) - .012 * cua(t, 6.0, 6.3, 6.35, 6.8)),
        'Pr': ham(T, lambda t: 4.2 * cua(t, .4, 1.2, 5.3, 6.4)),
        'Pq': ham(T, lambda t: -3.5 * cua(t, .6, 1.5, 5.1, 6.1) + 1.5 * lan(t)),
        'sr': ham(T, lambda t: -2.0 * cua(t, .5, 1.3, 5.3, 6.4)),
        'sp': ham(T, lambda t: 2.0 * cui(t - .05)),
        'cr': ham(T, lambda t: -2.6 * cua(t, .6, 1.4, 5.3, 6.4) - 1.0 * lan(t - .15)),
        'cp': ham(T, lambda t: 2.0 * cui(t - .10) - 3.0 * cua(t, 5.5, 6.2, 6.6, 7.5)),
        'cy': ham(T, lambda t: -3.0 * cui(t) - 2.0 * lan(t - .2)),
        'np': ham(T, lambda t: 3.5 * cui(t - .08) - 2.0 * cua(t, 5.6, 6.2, 6.7, 7.5)),
        'hp': ham(T, lambda t: 7.0 * cui(t - .12) - 6.0 * cua(t, 5.55, 6.15, 6.7, 7.6)),
        'hy': ham(T, lambda t: -9.0 * cui(t - .1) - 3.0 * lan(t - .25)),
        'hr': cong(T, (.5, -1.0), (1.5, -7.0), (2.4, -3.0), (3.2, -8.0), (4.1, -4.0), (4.9, -6.0), (6.2, 10.0), (6.9, 8.0)),
        'raiseL': ham(T, lambda t: 3.0 * cua(t, .5, 1.4, 5.3, 6.4) + 1.0 * lan(t - .2)),
        'raiseR': ham(T, lambda t: 2.0 * cua(t, .5, 1.4, 5.3, 6.4) - 1.0 * lan(t - .2)),
    }

    # hai tay đan nhẹ sau lưng
    TR = S([.092, .985, -.178], [-.72, -.68, .12], [-.08, -.10, -1], [.28, .05, -1], THA, 'hips', 'palm', .55)
    PH = S([.004, .995, -.188], [.86, -.48, .10], [.10, -.05, -1], [-.28, .05, -1], DAN, 'hips', 'palm', .55)
    VT = S([.270, .920, -.100], [.15, -.90, -.40], [-.75, -.15, -.62], [.35, .1, -1], THA, 'hips', 'palm', .5)
    VP = S([-.180, .920, -.100], [-.15, -.90, -.40], [.75, -.15, -.62], [-.35, .1, -1], THA, 'hips', 'palm', .5)

    def dua(sp, k):
        return lambda u: dict(sp, at=[sp['at'][0] - .010 * lan(u - .25), sp['at'][1] + .008 * k * lan(u - .35), sp['at'][2]])
    ts = [1.45, 2.2, 3.0, 3.8, 4.6, 5.4]
    return dict(
        T=T, than=than, buoc=buoc,
        tay={'left': [(0, None), (.10, None), (.65, VT)] + [(u, dua(TR, 1)(u)) for u in ts] + [(6.5, VT), (7.3, None), (T, None)],
             'right': [(0, None), (.22, None), (.80, VP)] + [(u + .06, dua(PH, -1)(u)) for u in ts] + [(6.6, VP), (7.4, None), (T, None)]},
        mat=mat(T, relaxed_eye=[(.8, 0), (1.5, .18), (4.6, .18), (5.2, 0)],
                smile_soft=[(1.0, .5), (4.6, .55), (5.7, .6), (6.25, 1.0), (7.0, .8)],
                blink_smile=[(5.7, 0), (6.25, .72), (6.9, .6), (7.35, 0)],
                brow_surprised=[(5.2, 0), (5.85, .55), (6.6, 0)],
                relaxed_mouth=[(1.2, .7), (4.6, .7), (6.0, 1.0)],
                blink=[(.55, 0), (.67, 1), (.87, 0), (3.1, 0), (3.22, 1), (3.42, 0), (5.45, 0), (5.57, 1), (5.77, 0)]),
        nhin=nhin(T, (.30, 0, 0), (.55, -9, -22), (1.5, -7, -18), (2.2, -10, -16), (2.9, -5, -19), (3.6, -10, -16), (4.3, -6, -18),
                  (5.2, -6, -16), (5.6, 0, 3), (6.6, 0, 0)))


def thoi_toc():
    """Mái rơi trước mắt: liếc lên, lấy hơi, thổi ngược lên hai lần rồi cười ngượng. Gió vào lò xo tóc do
    utils/avatarHairBlow.ts đẩy theo kênh miệng 'ou' của chính clip này."""
    T = 6.0
    than = {
        'Px': cong(T, (.9, .020), (2.6, .022), (3.6, -.012), (4.6, -.016), (5.4, -.004)),
        'Py': cong(T, (.6, -.010), (1.0, -.014), (1.55, -.006), (2.6, -.016), (3.3, -.010), (3.8, -.018), (5.0, -.014)),
        'Pr': cong(T, (.9, 2.6), (2.6, 2.8), (3.7, -1.8), (4.8, -2.0)),
        'sp': cong(T, (1.0, .5), (1.6, -1.8), (2.6, 1.4), (3.2, -1.0), (3.8, .8), (5.0, 1.0)),
        'cp': cong(T, (.9, .8), (1.65, -3.6), (2.7, 2.0), (3.2, -2.0), (3.8, 1.2), (5.0, .8)),
        'up': cong(T, (1.7, -2.0), (2.8, 1.2), (3.25, -1.2), (3.9, .8)),
        'cr': cong(T, (.9, -1.4), (2.6, -1.6), (3.7, 2.2), (4.8, 2.0)),
        'np': cong(T, (.6, 2.0), (1.6, -1.0), (2.0, -4.0), (2.7, -3.0), (3.15, 0), (3.5, -3.0), (4.1, 1.0), (5.0, 3.0)),
        'hp': cong(T, (.55, 9.0), (1.1, 8.0), (1.65, -1.0), (2.05, -8.5), (2.7, -6.5), (3.15, 0), (3.5, -6.0), (3.9, -2.0), (4.7, 5.0), (5.3, 4.0)),
        'hr': cong(T, (.6, -5.0), (1.4, -3.0), (2.2, 2.0), (3.0, -2.0), (3.5, 8.0), (4.0, 3.0), (4.8, -9.0), (5.4, -7.0)),
        'hy': cong(T, (.6, 4.0), (1.7, 1.0), (3.0, 0), (3.5, -7.0), (4.0, -4.0), (4.7, 6.0), (5.4, 3.0)),
        'raiseL': cong(T, (1.0, 2.0), (1.65, 5.0), (2.6, -1.0), (3.2, 3.0), (3.9, 0), (4.8, 6.0), (5.4, 3.0)),
        'raiseR': cong(T, (1.7, 4.5), (2.6, -1.5), (3.2, 2.5), (3.9, -.5), (4.85, 6.0), (5.4, 3.0)),
    }
    HONG = S([.238, .995, .040], [-.50, -.72, .48], [-.86, .10, -.48], [1, .1, -.35], THA, 'hips', 'palm', .5)

    def buong_(u, k):
        return S([-.225 - .010 * np.sin(2.2 * u), .880 + .012 * k, .045], [-.20, -.95, .22], [.95, -.20, .05], [-.6, -.1, -1], MEM, 'hips', 'palm', .5)
    return dict(
        T=T, than=than,
        tay={'left': [(0, None), (.20, None), (.62, S([.300, .960, .060], [-.2, -.85, .48], [-.8, -.1, -.55], [1, 0, -.5], THA, 'hips', 'palm', .5)),
                      (1.10, HONG), (2.3, HONG), (3.6, HONG), (4.9, HONG), (5.20, HONG), (5.78, None), (T, None)],
             'right': [(0, None), (.55, None), (1.3, buong_(1.3, 0)), (1.8, buong_(1.8, 1)), (2.7, buong_(2.7, -.3)),
                       (3.4, buong_(3.4, 1)), (4.2, buong_(4.2, 0)), (4.9, buong_(4.9, .6)), (5.75, None), (T, None)]},
        mat=mat(T, ou=[(1.72, 0), (1.90, .30), (2.55, .285), (2.80, 0), (3.20, 0), (3.34, .30), (3.66, .255), (3.85, 0)],
                pucker=[(1.72, 0), (1.90, .9), (2.55, .85), (2.80, 0), (3.20, 0), (3.34, .9), (3.66, .76), (3.85, 0)],
                puff=[(1.02, 0), (1.35, .9), (1.62, .85), (1.84, 0), (2.92, 0), (3.14, .7), (3.34, 0)],
                angry_mouth=[(.55, 0), (.85, .22), (1.15, .05), (1.40, .30), (1.70, .28), (1.90, .06), (2.70, .05), (2.95, .20), (3.20, .08), (3.40, .05), (3.90, 0)],
                brow_sad=[(.4, 0), (.8, .35), (1.3, .15), (2.8, 0), (3.0, .25), (3.4, 0), (4.6, 0), (5.0, .45), (5.6, .2)],
                brow_surprised=[(1.2, 0), (1.55, .55), (2.0, .15), (2.9, 0)],
                brow_angry=[(.4, 0), (.75, .20), (1.2, 0), (1.75, 0), (2.0, .25), (2.6, .2), (2.9, 0)],
                blink=[(.20, 0), (.32, 1), (.48, 0), (1.95, 0), (2.10, .30), (2.55, .22), (2.75, 0), (2.92, 0), (3.04, 1), (3.20, 0), (5.55, 0), (5.67, 1), (5.85, 0)],
                relaxed_mouth=[(.4, 0), (4.0, 0), (4.7, 1.0)],
                blink_smile=[(4.15, 0), (4.65, .72), (5.20, .66), (5.55, 0)],
                brow_happy=[(.5, 0), (4.0, 0), (4.6, 1.0)],
                happy_eye=[(.3, 0), (4.0, 0), (4.6, .5)]),
        nhin=nhin(T, (.25, 0, 0), (.45, 6, 24), (1.15, 5, 22), (1.45, 0, 8), (1.9, 3, 24), (2.7, -3, 22), (3.0, 2, 10),
                  (3.35, -9, 22), (3.85, -6, 18), (4.3, -14, -10), (4.75, 0, 0), (5.3, 0, 0)))


TRO = ng(((2, 6, 4), (40, 52, 28), (50, 60, 32), (56, 62, 34)), x=(3, 0, -3, -6), c=(10, 22, 12, 14, 16))


def don_buom():
    """Dõi mắt theo con bướm bay ngang, giơ một ngón cho đậu, cười, rồi nhìn theo nó bay lên."""
    T = 8.2
    than = {
        'Px': cong(T, (1.0, .016), (2.3, -.010), (3.6, -.026), (4.9, -.022), (5.9, .006), (7.0, .008)),
        'Py': cong(T, (.6, -.010), (1.6, -.004), (2.7, -.008), (3.15, -.016), (3.8, -.010), (5.3, -.004), (6.0, -.012), (6.8, -.004)),
        'Pq': cong(T, (1.0, 5.0), (2.4, -4.0), (3.6, -7.0), (5.0, -5.0), (6.0, 2.0), (7.0, 1.0)),
        'Pr': cong(T, (1.0, 1.6), (2.4, -1.0), (3.6, -2.4), (5.0, -2.0), (6.0, .8)),
        'sy': cong(T, (1.05, 3.0), (2.45, -2.0), (3.6, -3.4), (5.0, -2.6), (6.0, 1.2)),
        'cy': cong(T, (1.0, 5.0), (2.35, -3.0), (3.55, -5.0), (5.0, -4.0), (6.0, 2.0), (7.0, 1.0)),
        'cp': cong(T, (1.0, -.6), (2.6, .8), (3.6, 2.6), (4.8, 2.0), (5.8, -2.6), (6.8, -.8)),
        'ny': cong(T, (.75, 8.0), (1.5, 4.0), (2.2, -7.0), (3.4, -9.0), (4.9, -8.0), (5.8, 3.0), (6.8, 1.0)),
        'np': cong(T, (.8, -3.0), (2.0, -2.0), (3.4, 2.0), (4.9, 1.0), (5.8, -5.0), (6.8, -1.0)),
        'hy': cong(T, (.65, 14.0), (1.35, 8.0), (2.1, -12.0), (3.3, -15.0), (4.3, -13.0), (4.9, -12.0), (5.7, 2.0), (6.3, 6.0), (7.2, 0)),
        'hp': cong(T, (.7, -8.0), (1.4, -5.0), (2.1, -4.0), (3.3, 3.0), (4.8, 2.0), (5.65, -10.0), (6.3, -9.0), (7.2, 1.0)),
        'hr': cong(T, (.8, -3.0), (2.0, 2.0), (3.3, -9.0), (4.0, -12.0), (4.8, -8.0), (5.7, 4.0), (6.4, 2.0), (7.3, -5.0)),
        'raiseR': cong(T, (1.8, -1.0), (2.8, 4.0), (5.0, 3.0), (6.4, -.5)),
        'raiseL': cong(T, (1.0, 1.0), (3.0, -.8), (5.8, 2.0)),
    }
    DAU_ = S([-.215, 1.295, .235], [.30, .42, .86], [.10, -.90, .42], [-1, -.80, .55], TRO, 'upperChest', 'tip', .6)
    NUA = S([-.245, 1.075, .220], [.20, .10, .97], [.45, -.88, -.10], [-1, -.6, .1], THA)

    def dau(u):
        """Bướm đậu: ngón nhún xuống một chút rồi giữ."""
        nhun_ = np.exp(-((u - 3.25) / .16) ** 2)
        return dict(DAU_, at=[DAU_['at'][0] + .006 * np.sin(1.7 * u), DAU_['at'][1] - .022 * nhun_ + .007 * np.sin(2.3 * u), DAU_['at'][2]])

    def trai(u):
        return S([.255 + .010 * np.sin(1.6 * u), .905 + .012 * np.sin(2.1 * u), -.055], [.12, -.93, -.35], [-.9, -.2, .2], [.5, -.1, -1], MEM, 'hips', 'palm', .5)
    return dict(
        T=T, than=than,
        tay={'right': [(0, None), (1.55, None), (2.10, NUA)] + [(u, dau(u)) for u in (2.75, 3.25, 3.75, 4.3, 4.85, 5.3)] +
                      [(5.75, dict(DAU_, at=[-.230, 1.345, .215])), (6.55, NUA), (7.45, None), (T, None)],
             'left': [(0, None), (.7, None)] + [(u, trai(u)) for u in (1.8, 2.8, 3.8, 4.8, 5.8, 6.6)] + [(7.6, None), (T, None)]},
        mat=mat(T, ih=[(k * .2, k * .2 / T) for k in range(1, 41)], surprised_eye=[(.3, 0), (.65, .75), (1.8, .4), (2.8, .15), (3.25, .8), (3.9, 0), (5.2, 0), (5.6, .5), (6.3, 0)],
                brow_surprised=[(.3, 0), (.7, .8), (1.7, .35), (3.0, .2), (3.3, .7), (4.0, 0), (5.2, 0), (5.6, .55), (6.4, 0)],
                surprised_mouth=[(3.1, 0), (3.35, .14), (3.8, 0)],
                blink_smile=[(3.6, 0), (4.1, .55), (4.8, .45), (5.3, 0), (6.6, 0), (7.1, .5), (7.7, 0)],
                relaxed_mouth=[(2.6, .6), (3.6, 1.0), (7.0, 1.0)],
                brow_happy=[(2.6, .6), (3.8, 1.0)],
                blink=[(.40, 0), (.50, .8), (.64, 0), (4.55, 0), (4.67, 1), (4.87, 0), (7.45, 0), (7.57, 1), (7.77, 0)]),
        nhin=nhin(T, (.25, 0, 0), (.45, 30, 17), (.9, 24, 12), (1.25, 12, 20), (1.6, -2, 10), (1.95, -16, 16), (2.35, -26, 6),
                  (2.8, -22, 2), (3.25, -18, -6), (4.0, -17, -8), (4.9, -18, -6), (5.25, -10, 10), (5.6, 6, 22), (6.0, -4, 28),
                  (6.45, 10, 20), (6.9, 0, 0)))


def xoay_co():
    """Xoay cổ một vòng, tay xoa sau gáy, hạ vai thở ra nhẹ nhõm."""
    T = 8.0
    vong = lambda t: 2 * np.pi * muot(1.05, 4.9, t)
    r = lambda t: cua(t, .7, 1.45, 4.55, 5.25)
    than = {
        'Px': cong(T, (1.2, -.012), (2.4, .012), (3.6, -.010), (4.8, -.004), (6.0, .010), (7.0, .004)),
        'Py': cong(T, (1.0, -.004), (3.0, -.008), (5.0, -.002), (5.55, .004), (6.1, -.014), (6.9, -.006)),
        'sr': cong(T, (1.3, 1.6), (2.6, -1.4), (3.8, 1.0), (5.0, 0)),
        'cr': ham(T, lambda t: 2.6 * r(t) * np.sin(vong(t - .25))),
        'cp': ham(T, lambda t: 2.0 * r(t) * np.cos(vong(t - .2)) - 3.8 * cua(t, 5.0, 5.55, 5.7, 6.1) + 3.0 * cua(t, 5.75, 6.3, 6.6, 7.5)),
        'np': ham(T, lambda t: 8.0 * r(t) * np.cos(vong(t)) + 3.0 * cua(t, 6.0, 6.5, 6.7, 7.4)),
        'nr': ham(T, lambda t: 8.0 * r(t) * np.sin(vong(t))),
        'hp': ham(T, lambda t: 11.0 * r(t - .08) * np.cos(vong(t - .08)) - 4.0 * cua(t, 5.0, 5.55, 5.7, 6.1) + 4.0 * cua(t, 6.0, 6.55, 6.8, 7.5)),
        'hr': ham(T, lambda t: 11.0 * r(t - .08) * np.sin(vong(t - .08)) + 7.0 * cua(t, 6.3, 6.8, 7.0, 7.7)),
        'hy': ham(T, lambda t: -7.0 * r(t) * np.sin(vong(t + .2))),
        'raiseL': ham(T, lambda t: 4.0 * cua(t, 4.9, 5.55, 5.7, 6.1) - 2.5 * cua(t, 5.8, 6.3, 6.6, 7.6)),
        'raiseR': ham(T, lambda t: 3.0 * cua(t, .5, 1.3, 4.7, 5.5) - 2.5 * cua(t, 5.8, 6.3, 6.6, 7.6)),
    }
    GAY = S([-.122, 1.466, -.060], [.50, -.70, -.50], [.60, -.10, .80], [-1, .35, .65], CHAM, 'neck', 'palm', .62)
    TRUOC = S([-.170, 1.390, .030], [.55, .55, -.62], [.75, -.30, .58], [-1, -.3, .7], THA, 'upperChest', 'palm', .6)
    NUA = S([-.200, 1.100, .180], [.30, .85, .35], [.85, -.25, -.45], [-1, -.8, .2], THA)

    def xoa(u):
        """Xoa dọc gáy: lên xuống nhẹ, ngón co duỗi."""
        k = np.sin(2 * np.pi * .85 * (u - 1.5))
        return dict(GAY, at=[GAY['at'][0] - .012 * k, GAY['at'][1] + .014 * k, GAY['at'][2]],
                    ng=ng(tuple((a + 9 * k, b + 7 * k, c) for a, b, c in CHAM['g']), x=CHAM['x'], c=CHAM['c']))

    def trai(u):
        return S([.250 + .008 * np.sin(1.3 * u), .875 + .008 * np.sin(1.9 * u), .040], [.15, -.96, .22], [-.95, -.2, -.1], [.6, -.1, -1], MEM, 'hips', 'palm', .5)
    return dict(
        T=T, than=than,
        tay={'right': [(0, None), (.20, None), (.70, NUA), (1.15, TRUOC)] + [(u, xoa(u)) for u in (1.7, 2.3, 2.9, 3.5, 4.1, 4.6)] +
                      [(5.05, TRUOC), (5.65, NUA), (6.55, ben('right', .03, 0, .02)), (7.3, None), (T, None)],
             'left': [(0, None), (.6, None)] + [(u, trai(u)) for u in (1.6, 2.8, 4.0, 5.0)] + [(5.55, S([.325, .920, .080], [.3, -.93, .2], [-.9, -.3, -.1], [.6, -.1, -1], XOE, 'hips', 'palm', .5)), (6.2, ben('left', .035, 0, .025)), (6.8, None), (T, None)]},
        mat=mat(T, relaxed_eye=[(.7, 0), (1.3, .5), (5.0, .5), (5.6, 0)],
                blink=[(1.25, 0), (1.55, 1), (4.45, 1), (4.75, 0), (5.45, 0), (5.70, 1), (6.25, 1), (6.55, 0)],
                brow_sad=[(1.0, 0), (1.7, .35), (4.2, .3), (4.8, 0)],
                ou=[(5.55, 0), (5.75, .45), (6.15, .35), (6.45, 0)],
                brow_surprised=[(5.0, 0), (5.5, .45), (6.0, 0)],
                relaxed_mouth=[(1.0, .5), (5.2, .5), (6.4, 1.0)],
                blink_smile=[(6.55, 0), (6.95, .7), (7.4, .5), (7.75, 0)]),
        nhin=nhin(T, (.6, 0, 0), (1.2, -6, -8), (5.0, 0, -6), (5.5, 0, 10), (6.3, 0, -4), (6.8, 0, 0)))


def ngan_nga():
    """Ngân nga, hai tay đan lỏng ngang eo, trên thắt lưng, người lắc nhẹ hai bên."""
    T = 8.2
    w = lambda t: 2 * np.pi * .46 * (t - 1.0)
    lac = lambda t: np.sin(w(t)) * cua(t, .5, 1.5, 6.5, 7.7)
    nhun_ = lambda t: abs(np.sin(w(t))) * cua(t, .5, 1.5, 6.5, 7.7)
    than = {
        'Px': ham(T, lambda t: .028 * lac(t)),
        'Py': ham(T, lambda t: -.008 * cua(t, .3, 1.0, 6.8, 7.8) - .014 * nhun_(t)),
        'Pr': ham(T, lambda t: 3.0 * lac(t)),
        'Pq': ham(T, lambda t: -3.5 * lac(t - .25)),
        'sr': ham(T, lambda t: -1.4 * lac(t - .07)),
        'cr': ham(T, lambda t: -2.6 * lac(t - .14)),
        'cy': ham(T, lambda t: -4.0 * lac(t - .2)),
        'cp': ham(T, lambda t: -1.6 * cua(t, .5, 1.6, 6.6, 7.8) + 1.0 * nhun_(t - .1)),
        'nr': ham(T, lambda t: 3.4 * lac(t - .24)),
        'hr': ham(T, lambda t: 8.5 * lac(t - .34)),
        'hy': ham(T, lambda t: 4.0 * lac(t - .3)),
        'hp': ham(T, lambda t: -3.0 * cua(t, .8, 1.7, 6.4, 7.6) + 2.4 * nhun_(t - .42)),
        'raiseL': ham(T, lambda t: -1.0 * cua(t, .5, 1.6, 6.6, 7.8) + 2.0 * lac(t - .2)),
        'raiseR': ham(T, lambda t: -1.0 * cua(t, .5, 1.6, 6.6, 7.8) - 2.0 * lac(t - .2)),
    }
    TR = S([.095, 1.128, .263], [-.90, .06, .43], [-.30, -.35, -.89], [.68, -1, .55], DAN, 'upperChest', 'palm', .55)
    PH = S([.012, 1.143, .277], [.90, .02, .43], [.25, -.45, -.86], [-.68, -1, .55], THA, 'upperChest', 'palm', .55)
    VT = S([.215, 1.118, .215], [-.45, -.05, .89], [-.95, -.1, -.3], [.45, -1, -.1], MEM, 'upperChest', 'palm', .5)
    VP = S([-.215, 1.118, .215], [.45, -.05, .89], [.95, -.1, -.3], [-.45, -1, -.1], MEM, 'upperChest', 'palm', .5)

    def om(sp, k):
        return lambda u: dict(sp, at=[sp['at'][0] + .022 * lac(u - .2), sp['at'][1] + .014 * nhun_(u - .3), sp['at'][2] + .006 * k * lac(u - .3)])
    ts = [1.55, 2.1, 2.65, 3.2, 3.75, 4.3, 4.85, 5.4, 5.95]
    return dict(
        T=T, than=than,
        tay={'left': [(0, None), (.15, None), (.75, VT)] + [(u, om(TR, 1)(u)) for u in ts] + [(6.75, VT), (7.3, S([.315, 1.02, .085], [-.2, -.85, .48], [-.8, -.1, -.55], [1, 0, -.5], THA, 'hips', 'palm', .5)), (7.9, None), (T, None)],
             'right': [(0, None), (.30, None), (.90, VP)] + [(u + .06, om(PH, -1)(u)) for u in ts] + [(6.85, VP), (7.4, S([-.315, 1.02, .085], [.2, -.85, .48], [.8, -.1, -.55], [-1, 0, -.5], THA, 'hips', 'palm', .5)), (7.95, None), (T, None)]},
        mat=mat(T, blink_smile=[(1.1, 0), (1.7, .9), (3.6, .9), (3.95, .15), (4.5, .15), (4.95, .92), (6.4, .9), (7.0, 0)],
                ou=[(1.5, 0), (1.75, .28), (2.1, .08), (2.45, .30), (2.8, .08), (3.2, .34), (3.7, .0), (4.9, 0), (5.2, .30), (5.55, .08), (5.9, .32), (6.35, 0)],
                brow_happy=[(1.2, 1.0), (6.8, 1.0)], relaxed_mouth=[(1.0, 1.0), (7.0, 1.0)],
                blink=[(.40, 0), (.52, 1), (.72, 0), (7.3, 0), (7.42, 1), (7.62, 0)]),
        nhin=nhin(T, (.5, 0, 0), (1.3, 6, -6), (3.6, -6, -6), (4.2, 0, 2), (5.0, 6, -6), (6.4, -4, -4), (7.1, 0, 0)))


def ngam_mong():
    """Ngắm móng tay, xoay cổ tay xem hai mặt, rồi bật cười khẽ."""
    T = 7.4
    rung = lambda t: cua(t, 4.95, 5.15, 5.9, 6.2) * np.sin(2 * np.pi * 4.2 * (t - 4.95))
    than = {
        'Px': cong(T, (1.0, .022), (3.0, .026), (4.4, .014), (5.6, -.012), (6.6, -.004)),
        'Py': cong(T, (1.0, -.006), (3.0, -.010), (4.8, -.004), (5.4, -.012), (6.4, -.004)),
        'Pr': cong(T, (1.0, 2.6), (3.0, 2.8), (4.6, 1.4), (5.6, -1.6), (6.6, -.6)),
        'cr': cong(T, (1.1, -1.4), (3.1, -1.6), (5.6, 1.6), (6.6, .4)),
        'cy': cong(T, (1.1, -3.0), (2.8, -2.0), (4.4, -3.0), (5.6, 1.0)),
        'cp': ham(T, lambda t: 2.2 * cua(t, .6, 1.6, 4.4, 5.2) - 1.4 * cua(t, 4.6, 5.1, 5.9, 6.8) + 1.0 * rung(t - .05)),
        'np': ham(T, lambda t: 4.0 * cua(t, .5, 1.3, 4.4, 5.0)),
        'hp': ham(T, lambda t: 6.5 * cua(t, .5, 1.4, 4.3, 5.0) - 3.0 * cua(t, 4.9, 5.3, 5.8, 6.6) + 1.6 * rung(t - .1)),
        'hy': cong(T, (1.0, -7.0), (2.2, -5.0), (3.2, -9.0), (4.3, -7.0), (5.3, 3.0), (6.4, 2.0)),
        'hr': cong(T, (1.0, -5.0), (2.0, -8.0), (2.9, 4.0), (3.9, 7.0), (4.6, -2.0), (5.4, -10.0), (6.5, -6.0)),
        'raiseL': ham(T, lambda t: 1.2 * rung(t) + 3.0 * cua(t, 4.9, 5.2, 5.8, 6.5)),
        'raiseR': ham(T, lambda t: 1.2 * rung(t) + 3.0 * cua(t, 4.9, 5.2, 5.8, 6.5) + 2.0 * cua(t, .5, 1.5, 4.4, 5.4)),
    }
    XEM = ng(((6, 10, 6), (14, 18, 10), (22, 28, 14), (30, 36, 18)), x=(8, 2, -5, -12), c=(4, 24, 4, 6, 8))
    CO = ng(((30, 52, 34), (40, 60, 38), (48, 64, 40), (54, 66, 40)), x=(2, 0, -2, -4), c=(8, 20, 10, 12, 14))
    SAP = S([-.135, 1.265, .255], [.80, .22, .55], [.05, -.97, .20], [-1, -.75, .45], XEM, 'upperChest', 'palm', .55)
    NGUA = S([-.130, 1.285, .245], [.82, .30, .48], [-.10, .80, -.60], [-1, -.80, .45], CO, 'upperChest', 'palm', .62)
    XOAY = S([-.160, 1.295, .245], [.62, .60, .50], [.55, -.45, -.70], [-1, -.75, .45], XEM, 'upperChest', 'palm', .6)
    CUOI = S([-.085, 1.250, .210], [.70, .55, .45], [.20, -.35, -.91], [-1, -.70, .35], THA, 'upperChest', 'palm', .58)
    NUA = S([-.200, 1.020, .200], [.30, .05, .95], [.55, -.80, -.20], [-1, -.6, .1], THA)

    def trai(u):
        return S([.248, .885 + .010 * np.sin(1.8 * u), .050 + .008 * np.sin(1.2 * u)], [.10, -.96, .26], [-.95, -.2, -.1], [.6, -.1, -1], MEM, 'hips', 'palm', .5)
    return dict(
        T=T, than=than,
        tay={'right': [(0, None), (.25, None), (.75, NUA), (1.35, SAP), (1.9, doi(SAP, -.012, .018, .004)), (2.55, XOAY), (3.0, NGUA),
                       (3.6, doi(NGUA, .008, .010, 0)), (4.15, XOAY), (4.55, SAP), (5.15, CUOI), (5.75, doi(CUOI, 0, .012, 0)),
                       (6.45, NUA), (7.15, None), (T, None)],
             'left': [(0, None), (.6, None)] + [(u, trai(u)) for u in (1.7, 3.0, 4.3, 5.4)] + [(6.7, None), (T, None)]},
        mat=mat(T, brow_surprised=[(1.3, 0), (1.8, .4), (2.4, 0), (3.0, .55), (3.8, .1), (4.4, 0)],
                relaxed_eye=[(1.0, 0), (1.6, .2), (4.4, .2), (4.9, 0)],
                aa=[(4.9, 0), (5.1, .22), (5.25, .08), (5.4, .22), (5.55, .08), (5.7, .18), (5.95, 0)],
                blink_smile=[(4.5, 0), (5.05, .95), (5.9, .9), (6.6, 0)],
                smile_soft=[(1.5, .4), (4.3, .45), (5.0, 1.0), (6.2, .9)],
                relaxed_mouth=[(1.5, .6), (4.3, .6), (5.0, 1.0)],
                brow_happy=[(1.0, .8), (6.0, 1.0)],
                blink=[(.40, 0), (.52, 1), (.72, 0), (2.45, 0), (2.57, 1), (2.77, 0), (6.6, 0), (6.72, 1), (6.92, 0)]),
        nhin=nhin(T, (.35, 0, 0), (.6, -10, -10), (1.4, -6, -15), (2.0, -9, -12), (2.6, -12, -10), (3.3, -7, -15), (4.3, -9, -13),
                  (4.95, 0, 0), (6.8, 0, 0)))


# ======================= KHI NÓI (clip nền, hiện nhiều nhất) =======================
# Bàn tay mở thả lỏng, ngón cong nhẹ, ngón cái xuôi theo bàn tay (không dựng).
NOI = ng(((7, 13, 8), (11, 18, 11), (15, 22, 13), (19, 26, 15)), x=(3, 1, -2, -4), c=(12, 18, 6, 10, 10))


def noi_cho():
    """Lời nói thường: một tay, rồi tay kia, rồi cả hai, có quãng buông nghỉ; nhịp không đều. Lòng tay hơi ngửa,
    khuỷu sát sườn, bàn tay ngang sườn dưới và nằm ngoài thân nên không che ngực. Mặt để lớp cảm xúc lo."""
    T = 12.0
    R = S([X0 - .295, 1.130, .200], [-.38, .22, .90], [.45, .88, -.02], [-.55, -1, -.35], NOI, diem='palm', phan=.62)
    L_ = guong(R)
    r = lambda dx=0, dy=0, dz=0: doi(R, dx, dy, dz)
    l = lambda dx=0, dy=0, dz=0: doi(L_, dx, dy, dz)
    than = {'cp': nhip(T, (.8, 1.0), (1.9, .3), (2.5, .9), (3.8, -.3), (5.2, .8), (7.4, 1.2), (8.6, .2), (9.6, .9), (11.0, -.2)),
            'cy': nhip(T, (1.0, -2.0), (3.0, -.5), (5.3, 2.2), (6.6, 0), (7.9, -.6), (9.9, -1.8), (11.2, 0)),
            'np': nhip(T, (.9, -.4), (1.55, 1.4), (2.3, .1), (2.75, 1.0), (5.0, -.3), (5.85, 1.5), (7.95, 1.8), (8.6, -.2), (9.75, 1.2)),
            'hp': nhip(T, (.9, -.8), (1.6, 2.2), (2.3, -.3), (2.8, 1.4), (4.0, -.4), (5.9, 2.4), (7.0, -.6), (7.95, 2.6), (8.7, -.4), (9.8, 1.6), (11.0, -.2)),
            'hr': nhip(T, (1.2, 2.6), (3.2, 1.0), (4.4, -.6), (5.4, -3.0), (6.8, -.8), (7.8, 1.6), (9.9, 2.4), (11.3, 0)),
            'hy': nhip(T, (1.1, -2.4), (3.4, -.6), (5.2, 2.8), (6.7, .4), (8.0, -.8), (9.8, -2.0), (11.2, 0))}
    tay = {'right': K((0, None), (.25, None), (1.00, R), (1.55, r(-.012, -.022, .020)), (2.10, r(.004, .006, 0)), (2.70, r(-.020, -.012, .010)),
                      (3.45, None), (6.55, None), (7.45, r(-.006, .012, 0)), (7.95, r(-.016, -.020, .022)), (8.55, r(.006, -.004, 0)),
                      (9.45, r(.020, -.028, -.012)), (10.15, r(.012, -.012, .004)), (11.20, None), (T, None)),
           'left': K((0, None), (4.15, None), (5.05, l(.004, -.014, 0)), (5.80, l(.018, .016, .016)), (6.40, l(.006, -.010, 0)),
                     (6.90, l(.0, -.030, -.010)), (7.65, l(.012, -.004, -.006)), (8.20, l(.020, -.032, .010)), (9.20, None), (T, None))}
    # Lúc lên và xuống, cánh tay dạng thêm một chút để bàn tay đi ngoài hông chứ không quệt trước quần.
    dang = [('right', .62, .55, 8), ('right', 3.10, .60, 8), ('right', 6.98, .60, 8), ('right', 10.70, .70, 9),
            ('left', 4.62, .60, 8), ('left', 8.72, .70, 8)]
    return dict(T=T, than=than, tay=tay, dang=dang, tre=1.0, co_tay=(45., 34.),
                mat={'blink': [(0, 0), (2.9, 0), (3.02, 1), (3.22, 0), (6.1, 0), (6.22, 1), (6.42, 0), (10.6, 0), (10.72, 1), (10.92, 0), (T, 0)]})


CLIPS = {
    'lyra_talk_idle': noi_cho,
    'lyra_idle_butterfly': don_buom,
    'lyra_idle_neck_roll': xoay_co,
    'lyra_idle_hum': ngan_nga,
    'lyra_idle_check_hand': ngam_mong,
    'lyra_idle_blow_hair': thoi_toc,
    'lyra_idle_music': lambda: go_got(nhac_tai()),
    'lyra_idle_music_neck': lambda: go_got(nhac_co()),
    'lyra_idle_sway': chap_lung,
    'lyra_idle_toe_tap': ve_mui_giay,
}


# ---------- số đo ----------
def cang_tay(N, cao=None):
    """Độ lún (mm, phân vị 99) của cẳng tay kèm tay áo (đỉnh ăn theo lowerArm) vào thân, áo."""
    X = dung.skin(N, dung.TAT)
    nm = dung.phap(X, dung.TAT)
    than = np.isin(dung.G, ['T', 'S'])
    cay = cKDTree(X[than])
    v, vn = X[than], nm[than]
    out = {}
    for s in ('left', 'right'):
        q = X[CANG[s]]
        d, i = cay.query(q, k=6, distance_upper_bound=.04)
        ok = np.isfinite(d).all(1)
        dep = np.zeros(len(q))
        ii = i[ok]
        sd = ((q[ok][:, None] - v[ii]) * vn[ii]).sum(2)
        dep[ok] = np.maximum(-np.median(sd, axis=1), 0)
        out[s] = round(float(np.sort(dep)[int(.99 * (len(dep) - 1))]) * 1000, 1)
    return out


CANG = {}
for _s in ('left', 'right'):
    _w = np.where(dung.BI == dung.L.thu.index(_s + 'LowerArm'), dung.W, 0).sum(1)
    CANG[_s] = _w > .5


def do(ten, clip, t, KQ):
    def q(N, b):
        return Rt.from_matrix(N.loc[b] if b in N.loc else N.G[cha[b]].T @ N.G[b])
    out = {}
    for s, s1 in (('left', 1), ('right', -1)):
        side = flex = tw = fore = elbow = 0.
        for N in KQ:
            h = q(N, s + 'Hand')
            d = h.apply([s1, 0, 0])
            a = h.as_quat()
            side = max(side, abs(np.degrees(np.arcsin(np.clip(d[2], -1, 1)))))
            flex = max(flex, abs(np.degrees(np.arctan2(-d[1], d[0] * s1))))
            tw = max(tw, abs((np.degrees(2 * np.arctan2(a[0], a[3])) + 180) % 360 - 180))
            lo = q(N, s + 'LowerArm')
            a = lo.as_quat()
            fore = max(fore, abs((np.degrees(2 * np.arctan2(a[0], a[3])) + 180) % 360 - 180))
            elbow = max(elbow, np.degrees(np.arccos(np.clip(lo.apply([s1, 0, 0])[0] * s1, -1, 1))))
        P = np.array([N.p[s + 'Hand'] for N in KQ])
        v = np.diff(P, axis=0) * dung.FPS
        dv = np.linalg.norm(np.diff(v, axis=0), axis=1)
        out[s] = dict(be=round(side), gap=round(flex), xoan=round(tw), sap=round(fore), khuyu=round(elbow),
                      dv=round(float(dv.max()), 2), v=round(float(np.linalg.norm(v, axis=1).max()), 2))
    truot = 0.
    for s in ('left', 'right'):  # mũi chân không nhấc, không vẽ thì không được trượt
        if s in clip.get('buoc', {}) and ten == 'lyra_idle_toe_tap':
            continue
        P = np.array([N.p[s + 'Toes'] for N in KQ])
        truot = max(truot, float(np.linalg.norm(P - N0.p[s + 'Toes'], axis=1).max()) * 1000)
    out['truot_mm'] = round(truot, 1)
    out['hut_chan_mm'] = round(max(N.hut for N in KQ) * 1000, 1)
    nen = dung.xuyen(dung.N0x)
    for s in ('left', 'right'):
        P = np.array([N.p[s + 'Hand'] for N in KQ])
        dv = np.linalg.norm(np.diff(P, 2, axis=0), axis=1) * dung.FPS
        if dv.max() > .33:
            print('  giật', s, round(float(t[int(dv.argmax()) + 1]), 2), round(float(dv.max()), 2))
    xs = [dung.xuyen(KQ[i]) for i in range(0, len(KQ), 3)]
    out['lun_cm'] = {k: round(max(x[k] for x in xs) - nen[k], 2) for k in nen if not k.endswith('gan')}
    nen = cang_tay(dung.N0x)
    cs = [(cang_tay(KQ[i]), round(float(t[i]), 1)) for i in range(0, len(KQ), 4)]
    out['cang_mm'] = {k: max((round(c[k] - nen[k], 1), u) for c, u in cs) for k in nen}
    return out


if __name__ == '__main__':
    for ten in (sys.argv[1:] or list(CLIPS)):
        clip = CLIPS[ten]()
        t, KQ, info = dung.dung(clip)
        kep_clip(KQ)
        don_xoan(ten, KQ)
        kep_clip(KQ)  # dồn xoắn xoay trục gập: kẹp lại cổ tay
        dung.ghi(ten, clip, t, KQ)
        print(ten, do(ten, clip, t, KQ))
        hut = [(s, u, h, a) for s, u, h, a in info if h > 4]
        if hut:
            print('  hụt tầm (tay, giây, mm, xoắn):', hut[:8])
