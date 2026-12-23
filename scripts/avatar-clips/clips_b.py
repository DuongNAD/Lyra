"""25 clip của đợt B (23/12): dựng trong không gian GÓC KHỚP nên không thể vượt giới hạn tay.

   VRM=<bellatrix mhjrt10.vrm> python3 -B clips_b.py [tên...]      ghi vào liva-ui/public/animations/lyra
   RA=<thư mục khác> để ghi thử ra chỗ khác.

Một tay = [u(3), xoay dọc cánh tay, khuỷu, sấp/ngửa, bẻ ngang, gập, xoắn bàn tay, ngón...]. Tư thế khoá
được giải bằng tối ưu CÓ CHẶN BIÊN theo đúng định nghĩa của avatarArmLimits.ts, rồi nội suy từng góc:
cánh tay trên đi trước, khuỷu, cẳng tay, cổ tay, ngón trễ dần."""
import os
import sys

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation as Rt

from dung import (FPS, NEN, N0, R0, L, curve, smooth, than, nguoi, ngon_bones, ngon_loc, diem_tay, ghi, cha)
from clips import mat, nhip, nhin, ng, MEM, XOE, THA, NAM_LONG

X0 = .048
SIDES = ('left', 'right')
SG = {'left': 1, 'right': -1}
# cận trên có chừa lề so với giới hạn thật (bẻ ngang 20, gập 60/75, xoắn bàn 25, sấp ngửa 85, khuỷu 145)
LIM = dict(bend=(1.5, 142.), fore=(-82., 82.), side=(-17.5, 17.5), flex=(-56., 56.), tw=(-22., 22.))
FLEX_GAN = (-71., 71.)

ONG = ng(((3, 5, 3), (4, 6, 4), (6, 8, 5), (8, 10, 6)), x=(3, 0, -2, -5), c=(8, 18, 8, 10, 12))   # khép, gần thẳng
CHE = ng(((14, 20, 12), (18, 26, 16), (24, 32, 20), (30, 36, 22)), x=(1, 0, -1, -3), c=(14, 26, 16, 16, 18))   # che miệng
MOC = ng(((45, 60, 35), (55, 70, 40), (62, 75, 40), (68, 75, 40)), x=(1, 0, -2, -4), c=(12, 24, 14, 16, 18))   # nắm tay hờ
NAM_GON = ng(((70, 90, 58), (76, 92, 58), (80, 94, 58), (84, 94, 58)), x=(0, 0, -1, -1), c=(16, 26, 16, 34, 36))   # nắm hờ gọn, ngón khép
CHI = ng(((4, 6, 4), (70, 85, 45), (76, 85, 45), (80, 85, 45)), x=(2, 0, -2, -4), c=(14, 28, 16, 22, 26))
HONG = ng(((10, 14, 8), (14, 18, 10), (18, 22, 14), (24, 28, 16)), x=(2, 0, -2, -5), c=(2, 6, 0, 0, 0))


# ---------- quay ----------
def rm(v):
    return Rt.from_rotvec(v).as_matrix()


def rx(a):
    return L.rx(np.radians(a))


def cham(side, dt):
    """Ma trận quay đưa trục tay (s,0,0) về hướng d, không xoắn (đúng setFromUnitVectors của TS)."""
    a = np.array([SG[side], 0, 0.])
    d = dt / np.linalg.norm(dt)
    v = np.cross(a, d)
    s = np.linalg.norm(v)
    return np.eye(3) if s < 1e-9 else rm(v / s * np.arctan2(s, a @ d))


def xoan_x(M):
    q = Rt.from_matrix(M).as_quat()
    a = np.degrees(2 * np.arctan2(q[0], q[3]))
    return (a + 180) % 360 - 180


def khop(side, p):
    """Ba quay cục bộ từ 9 tham số (độ cho bốn góc dưới)."""
    s = SG[side]
    u = UA0[side] @ rm(p[0:3]) @ rx(p[3])
    bend = L.ry(np.radians(-s * p[4]))              # gập khuỷu: trục (0,-s,0)
    lo = bend @ rx(p[5])
    a, f = np.radians(p[6]), np.radians(p[7])
    d = np.array([s * np.cos(a) * np.cos(f), -np.cos(a) * np.sin(f), np.sin(a)])
    h = cham(side, d) @ rx(p[8])
    return u, lo, h


def phan_tich(side, U, Lo, H):
    """Đổi ba quay cục bộ (tư thế đứng) ra tham số; trả (U đã xoay cho khuỷu thành bản lề, p)."""
    s = SG[side]
    d = Lo @ np.array([s, 0, 0.])
    roll = np.degrees(np.arctan2(-d[1], d[2]))
    U2 = U @ rx(roll)
    lo = rx(-roll) @ Lo
    d = lo @ np.array([s, 0, 0.])
    bend = np.degrees(np.arccos(np.clip(d[0] * s, -1, 1)))
    fore = xoan_x(L.ry(np.radians(s * bend)) @ lo)
    e = H @ np.array([s, 0, 0.])
    a = np.degrees(np.arcsin(np.clip(e[2], -1, 1)))
    f = np.degrees(np.arctan2(-e[1], e[0] * s))
    tw = xoan_x(cham(side, e).T @ H)
    return U2, np.array([0, 0, 0, 0, bend, fore, a, f, tw], float)


UA0, P0 = {}, {}
for _s in SIDES:
    UA0[_s], P0[_s] = phan_tich(_s, NEN[_s + 'UpperArm'], NEN[_s + 'LowerArm'], NEN[_s + 'Hand'])
NGON = {s: [b for b in ngon_bones(s) if b in NEN] for s in SIDES}


def ngon_vec(side, sp):
    fl = ngon_loc(side, sp)
    return np.concatenate([Rt.from_matrix(NEN[b].T @ fl[b]).as_rotvec() for b in NGON[side]])


def ngon_mat(side, vec):
    return {b: NEN[b] @ rm(vec[3 * i:3 * i + 3]) for i, b in enumerate(NGON[side])}


# ---------- mô tả tư thế khoá ----------
def P(at, f=None, p=None, e=None, pt='palm', neo='upperChest', ng_=None, **kw):
    """Đặt một điểm của bàn tay vào chỗ `at` (toạ độ dáng đứng), hướng ngón `f`, lòng bàn tay `p`,
    khuỷu ngả về `e`. Góc kw (flex=, fore=, side=) là mong muốn mềm."""
    return dict(kind='ik', at=np.array(at, float), f=f, p=p, e=e, pt=pt, neo=neo, ng=ng_ or MEM, kw=kw)


def M(side, dx, y, z):
    """Điểm cách giữa thân `dx` về PHÍA NGOÀI của tay `side` (âm là sang bên kia)."""
    return (X0 + SG[side] * dx, y, z)


def V3(side, x, y, z):
    return (SG[side] * x, y, z)


def THO(p, ngon):
    """Tư thế đã giải sẵn: 9 tham số tay và vectơ ngón (dùng cho chỗ chạm dò theo lưới)."""
    return dict(kind='tho', p=np.array(p, float), fing=np.array(ngon, float))


def LOC(loc):
    """Dáng đã dò sẵn trên lưới, cho bằng góc cục bộ từng xương (tay_nguc.json)."""
    return dict(kind='loc', loc=loc)


def tu_goc_cuc_bo(side, loc):
    u, lo, h = (np.array(loc[side + n]) for n in ('UpperArm', 'LowerArm', 'Hand'))
    U2, p = phan_tich(side, u, lo, h)
    p = np.array(p, float)
    p[0:3] = Rt.from_matrix(UA0[side].T @ U2).as_rotvec()
    fing = np.concatenate([Rt.from_matrix(NEN[b].T @ np.array(loc[b])).as_rotvec() if b in loc else np.zeros(3) for b in NGON[side]])
    return p, fing


def A(ng_=None, **kw):
    """Cộng thêm vào dáng đứng: ab (dạng ra), fw (đưa trước), roll, be (gập khuỷu), fore, side, flex, tw."""
    return dict(kind='goc', ng=ng_, kw=kw)


def khuon_nguc(q, du=.02):
    """Phạt khi điểm lọt vào khối thân (đơn vị ~ tỉ lệ lún)."""
    x, y, z = q
    if not .80 < y < 1.34:
        return 0.
    a = np.interp(y, [.80, .95, 1.05, 1.16, 1.28, 1.34], [.155, .150, .118, .130, .135, .09])
    bt = np.interp(y, [.80, .95, 1.05, 1.19, 1.28, 1.34], [.095, .100, .095, .165, .105, .07])
    bs = np.interp(y, [.80, .90, 1.05, 1.28, 1.34], [.13, .14, .10, .12, .08])
    zz = z + .012
    r = np.hypot((x - X0) / (a + du), zz / ((bt if zz > 0 else bs) + du))
    return max(0., 1 - r)


def giai(N, side, sp):
    """Trả (p[9], vectơ ngón)."""
    s = SG[side]
    fing = ngon_vec(side, sp['ng'])
    fl = ngon_mat(side, fing)
    an = sp['neo']
    D = N.G[an] @ N0.G[an].T
    T = N.p[an] + D @ (sp['at'] - N0.p[an])
    Gsh = N.G[side + 'Shoulder']
    S = N.p[side + 'UpperArm']
    v1 = R0[side + 'LowerArm'] - R0[side + 'UpperArm']
    v2 = R0[side + 'Hand'] - R0[side + 'LowerArm']
    pt = diem_tay(side, sp['pt'], fl)
    Du = N.G['upperChest'] @ N0.G['upperChest'].T
    u_n = lambda v: D @ (np.array(v, float) / np.linalg.norm(v))
    f = None if sp['f'] is None else u_n(sp['f'])
    pl = None if sp['p'] is None else u_n(sp['p'])
    if f is not None and pl is not None:
        pl = pl - f * (f @ pl)
        pl /= np.linalg.norm(pl)
    e = None if sp['e'] is None else u_n(sp['e'])
    lo_, hi_ = LIM['flex']
    lb = np.array([-3.2] * 3 + [LIM['bend'][0], LIM['fore'][0], LIM['side'][0], lo_, LIM['tw'][0]])
    ub = np.array([3.2] * 3 + [LIM['bend'][1], LIM['fore'][1], LIM['side'][1], hi_, LIM['tw'][1]])
    mong = dict(bend=None, fore=0., side=0., flex=0., tw=0.)
    mong.update(sp['kw'])

    def fk(q):
        p = np.array([q[0], q[1], q[2], 0, q[3], q[4], q[5], q[6], q[7]])
        u, lo, h = khop(side, p)
        Gu = Gsh @ u
        E = S + Gu @ v1
        Gl = Gu @ lo
        W = E + Gl @ v2
        return E, W, Gl @ h, Gl

    def res(q):
        E, W, Gh, _ = fk(q)
        r = list((W + Gh @ pt - T) / .01)
        r += list((Gh @ np.array([s, 0, 0.]) - f) * 1.6) if f is not None else [0, 0, 0]
        r += list((Gh @ np.array([0, -1, 0.]) - pl) * 1.1) if pl is not None else [0, 0, 0]
        if e is not None:
            m = E - (S + W) / 2
            r += list((m / max(np.linalg.norm(m), 1e-6) - e) * .8)
        else:
            r += [0, 0, 0]
        r += [(q[5] - mong['side']) / 30, (q[6] - mong['flex']) / 75, (q[7] - mong['tw']) / 40,
              (q[4] - mong['fore']) / 160, 0 if mong['bend'] is None else (q[3] - mong['bend']) / 30]
        r += list(q[0:3] * .12)
        for a, b, k in ((E, E, 0), (E, W, .35), (E, W, .65), (W, W, 0), (W + Gh @ pt, W + Gh @ pt, 0)):
            du = .045 if k in (.35, .65) or (k == 0 and a is E) else .02
            r.append(12 * khuon_nguc(N0.p['upperChest'] + Du.T @ (a + (b - a) * k - N.p['upperChest']), du))
        return np.array(r)

    q0 = P0[side][[0, 1, 2, 4, 5, 6, 7, 8]].copy()
    q0[3:] = np.clip(q0[3:], lb[3:], ub[3:])
    rg = np.random.default_rng(7)
    best = None
    for i in range(14):
        st = q0.copy()
        if i:
            st[0:3] = rg.uniform(-1.6, 1.6, 3)
            st[3] = rg.uniform(20, 130)
            st[4] = rg.uniform(-60, 60)
        sol = least_squares(res, np.clip(st, lb, ub), bounds=(lb, ub), max_nfev=120)
        if best is None or sol.cost < best.cost:
            best = sol
    q = best.x
    E, W, Gh, _ = fk(q)
    err = np.linalg.norm(W + Gh @ pt - T) * 100
    ef = 0 if f is None else np.degrees(np.arccos(np.clip(Gh @ np.array([s, 0, 0.]) @ f, -1, 1)))
    ep = 0 if pl is None else np.degrees(np.arccos(np.clip(Gh @ np.array([0, -1, 0.]) @ pl, -1, 1)))
    if os.environ.get('GIAI'):
        print('   ik %s lech %.1fcm f %.0f p %.0f | khuyu %.0f fore %.0f side %.0f flex %.0f tw %.0f' %
              (side, err, ef, ep, q[3], q[4], q[5], q[6], q[7]))
    return np.array([q[0], q[1], q[2], 0, q[3], q[4], q[5], q[6], q[7]]), fing


def goc(side, sp):
    s = SG[side]
    k = sp['kw']
    p = P0[side].copy()
    # quay quanh trục của vai (hệ cha): dạng ra = quanh z, đưa trước = quanh y/x
    Rn = L.rz(np.radians(s * k.get('ab', 0))) @ rx(-k.get('fw', 0)) @ UA0[side]
    p[0:3] = Rt.from_matrix(UA0[side].T @ Rn).as_rotvec()
    for i, n in ((3, 'roll'), (4, 'be'), (5, 'fore'), (6, 'side'), (7, 'flex'), (8, 'tw')):
        p[i] += k.get(n, 0)
    fing = np.zeros(3 * len(NGON[side])) if sp['ng'] is None else ngon_vec(side, sp['ng'])
    return p, fing


# trễ theo khớp (giây)
TRE = np.array([0, 0, 0, .02, .05, .08, .12, .12, .10])
TRE_NGON = .17
TEN = dict(roll=3, be=4, fore=5, side=6, flex=7, tw=8)


def nhieu(t, T, seed, f0, loop):
    """Dao động chậm hai tần số; clip lặp thì tần số là bội của 1/T."""
    r = np.random.default_rng(seed)
    out = 0
    for k, (amp, hs) in enumerate(((.7, 1.0), (.3, 1.73))):
        fr = f0 * hs * r.uniform(.85, 1.15)
        if loop:
            fr = max(1, round(fr * T)) / T
        out = out + amp * np.sin(2 * np.pi * fr * t + r.uniform(0, 6.28))
    return out


def truoc_bung(N, side):
    """Bàn tay ở trước thân (trong bề ngang hông) mà thấp hơn thắt lưng: cổ tay dưới 1,045 m
    hoặc đầu ngón dưới 1,01 m (thắt lưng mhjrt10 khoảng 1,04 m)."""
    W = N.p[side + 'Hand'] - (N.p['hips'] - R0['hips'])
    mui = W + N.G[side + 'Hand'] @ np.array([SG[side] * .07, 0, 0.])
    # q đã bỏ dịch chuyển của hông nên so với vị trí nghỉ của hông
    x0, z0 = R0['hips'][0], R0['hips'][2]
    return any(abs(q[0] - x0) < .178 and q[2] - z0 > .065 and q[1] < thap for q, thap in ((W, 1.052), (mui, 1.018)))


def co_tay_o(N, side, p):
    u, lo, _ = khop(side, p[:9])
    Gu = N.G[side + 'Shoulder'] @ u
    return N.p[side + 'UpperArm'] + Gu @ (R0[side + 'LowerArm'] - R0[side + 'UpperArm']) + Gu @ lo @ (R0[side + 'Hand'] - R0[side + 'LowerArm'])


def gian(side, keys, vals, cf, T, amax=6.5):
    """Đủ thời gian để rời và về dáng nghỉ: khoá cách dáng nghỉ D mét phải cách đầu (cuối) clip
    ít nhất sqrt(6·D/amax) giây. Khoá chờ sát đầu, sát cuối bị bỏ; khoá khác bị đẩy vào trong."""
    N = nguoi(*than(cf, 0.))
    W0 = co_tay_o(N, side, P0[side])
    D = [float(np.linalg.norm(co_tay_o(N, side, v) - W0)) for v in vals]
    n = len(keys)
    giu = [i for i in range(n) if i in (0, n - 1) or not (keys[i][1] is None and (keys[i][0] < .2 or keys[i][0] > T - .35))]
    ks = [keys[i][0] for i in giu]
    req = [np.sqrt(6 * D[i] / amax) for i in giu]
    m = len(ks)
    for j in range(1, m - 1):
        ks[j] = max(ks[j], min(req[j], T * .4), ks[j - 1] + (.12 if j > 1 else 0))
    for j in range(m - 2, 0, -1):
        ks[j] = min(ks[j], T - min(req[j], T * .4) - .18, ks[j + 1] - (.12 if j < m - 2 else .05))
    return ks, vals[giu]


def dung_b(clip):
    T = clip['T']
    loop = clip.get('loop', False)
    n = int(round(T * FPS))
    t = np.arange(n + 1) / FPS
    cf = {k: (lambda u, v=v: curve(v, u)[0]) for k, v in clip['than'].items()}
    env = np.ones_like(t) if loop else smooth(0, .25, t) * (1 - smooth(T - .35, T, t))
    song = clip.get('song', 1.0)

    def loc_hinh(x, sigma, rest):
        if loop:
            y = gaussian_filter1d(x[:-1], sigma, axis=0, mode='wrap')
            return np.concatenate([y, y[:1]])
        # đệm bằng dáng nghỉ: vào và ra từ vận tốc 0
        return rest + gaussian_filter1d(x - rest, sigma, axis=0, mode='constant')

    ARM = {}
    for side in SIDES:
        keys = clip['tay'].get(side, [(0, None), (T, None)])
        vals = []
        for tk, sp in keys:
            if sp is None:
                p, fing = P0[side].copy(), np.zeros(3 * len(NGON[side]))
            elif sp['kind'] == 'tho':
                p, fing = sp['p'], sp['fing']
            elif sp['kind'] == 'goc':
                p, fing = goc(side, sp)
            elif sp['kind'] == 'loc':
                p, fing = tu_goc_cuc_bo(side, sp['loc'])
            else:
                p, fing = giai(nguoi(*than(cf, tk)), side, sp)
            vals.append(np.concatenate([p, fing]))
        vals = np.array(vals)
        ks = [k for k, _ in keys]
        if not loop:
            ks, vals = gian(side, keys, vals, cf, T)
        col = []
        for j in range(vals.shape[1]):
            d = (TRE[j] if j < 9 else TRE_NGON) * clip.get('tre', 1.)
            kj = [(tk, v) for tk, v in zip(ks, vals[:, j])]
            u = t - d
            if loop:
                u = np.mod(u, T)
            col.append(curve(kj, u))
        rest = np.concatenate([P0[side], np.zeros(3 * len(NGON[side]))])
        X = loc_hinh(np.array(col).T, clip.get('loc', 1.8), rest)
        # dao động cộng thêm (vẫy tay, xốc vai...) và nhịp sống
        seed = 11 if side == 'left' else 29
        for j, amp, f0 in ((0, .012, .45), (1, .012, .38), (2, .012, .52), (4, 1.6, .5), (5, 2.2, .42),
                           (6, 1.6, .55), (7, 3.2, .6)):
            X[:, j] += song * amp * env * nhieu(t, T, seed + j, f0, loop)
        rung = nhieu(t, T, seed + 40, .5, loop) * song * env
        for i, b in enumerate(NGON[side]):
            if 'Thumb' not in b:
                X[:, 9 + 3 * i + 2] += -SG[side] * np.radians(4.0) * rung * (1 + .12 * i % 1.0)
        for name, val in clip.get('them', {}).get(side, {}).items():
            if name == 'ngon':          # gập đều bốn ngón (độ, dương là nắm lại)
                for i, b in enumerate(NGON[side]):
                    if 'Thumb' not in b:
                        X[:, 9 + 3 * i + 2] += -SG[side] * np.radians(val(np.maximum(t - TRE_NGON * .5, 0))) * env
            else:
                X[:, TEN[name]] += val(t) * env
        if not loop:
            X = rest + (X - rest) * smooth(0, .2, t)[:, None] * (1 - smooth(T - .2, T, t))[:, None]
        flex = FLEX_GAN if clip.get('gan') else LIM['flex']
        for j, (lo_, hi_) in ((4, LIM['bend']), (5, LIM['fore']), (6, LIM['side']), (7, flex), (8, LIM['tw'])):
            r0 = P0[side][j]
            X[:, j] = np.clip(X[:, j], min(lo_, r0), max(hi_, r0))
        ARM[side] = X

    B = {k: np.array([cf[k](u) for u in t]) for k in cf}

    def them_than(k, val):
        B[k] = B.get(k, np.zeros_like(t)) + val * env

    thd = clip.get('tho', 1.0)
    fr = max(1, round(T / 3.6)) / T if loop else .28
    tho = np.sin(2 * np.pi * fr * t - .4)
    for k, amp in (('cp', -.9), ('up', -.6), ('sp', -.3), ('hp', .5), ('raiseL', 1.0), ('raiseR', 1.0)):
        them_than(k, thd * amp * tho)
    for k, amp, f0, sd in (('hy', 1.6, .33, 1), ('hr', 1.5, .29, 2), ('hp', 1.0, .41, 3), ('cy', .7, .23, 4),
                           ('sr', .6, .27, 5), ('Px', .005, .21, 6), ('Pr', .7, .21, 6), ('nr', .6, .31, 7)):
        them_than(k, thd * song * amp * nhieu(t, T, 100 + sd, f0, loop))
    for k, v in clip.get('them_than', {}).items():
        B[k] = B.get(k, np.zeros_like(t)) + v(t)

    def khung_(i):
        u = t[i]
        c = {k: (lambda _u, v=v[i]: v) for k, v in B.items()}
        loc, hips = than(c, u)
        for side in SIDES:
            x = ARM[side][i]
            U, Lo, H = khop(side, x[:9])
            loc[side + 'UpperArm'], loc[side + 'LowerArm'], loc[side + 'Hand'] = U, Lo, H
            loc.update(ngon_mat(side, x[9:]))
        buoc = {s: np.array([curve(k, u)[0] for k in xyz]) for s, xyz in clip.get('buoc', {}).items()}
        N = nguoi(loc, hips, buoc=buoc)
        N.loc = {b: v for b, v in loc.items() if not b.endswith(('UpperLeg', 'LowerLeg', 'Foot', 'Toes'))}
        return N

    KQ = [khung_(i) for i in range(len(t))]
    # Chặn gia tốc bàn tay: chỗ vận tốc đổi quá 0,33 m/s giữa hai khung thì làm mượt riêng đoạn đó.
    for it in range(60):
        nua = 3 + it // 8          # đoạn nào mãi chưa đạt thì nới cửa sổ
        W = np.array([[N.p['leftHand'], N.p['rightHand']] for N in KQ])
        if not loop:        # kể cả lúc vào và ra: trước và sau clip tay đứng yên ở dáng nghỉ
            W = np.concatenate([W[:1], W[:1], W, W[-1:], W[-1:]])
        dv = np.linalg.norm(np.diff(W, 2, axis=0), axis=2) * FPS
        nong = np.zeros(len(t))
        for j, side in enumerate(SIDES):
            xau = np.where(dv[:, j] > .33)[0] + (1 if loop else -1)
            xau = np.clip(xau, 0, len(t) - 1)
            if not len(xau):
                continue
            w = np.zeros(len(t))
            for i in xau:
                w[max(i - nua, 0):i + nua + 1] = 1
            w = gaussian_filter1d(w[:len(t)], 1.5)[:, None]
            if not loop:
                w *= (smooth(0, .07, t) * (1 - smooth(T - .07, T, t)))[:, None]
            X = ARM[side]
            if loop:
                Y = gaussian_filter1d(X, 1.2, axis=0, mode='wrap')
            else:           # đệm dáng nghỉ hai đầu để vận tốc vào, ra về 0
                Y = gaussian_filter1d(np.pad(X, ((8, 8), (0, 0)), mode='edge'), 1.2, axis=0, mode='nearest')[8:-8]
            ARM[side] = X + (Y - X) * w
            nong += w[:, 0]
        if not nong.any():
            break
        for i in np.where(nong > 1e-3)[0]:
            KQ[i] = khung_(i)
    # Tay không được ở trước vùng dưới thắt lưng, kể cả lúc chuyển: dạng cánh tay ra cho đi vòng ngoài sườn.
    for _ in range(18):
        sua = False
        for side in SIDES:
            xau = []
            for i, N in enumerate(KQ):
                if truoc_bung(N, side):
                    xau.append(i)
            if not xau:
                continue
            sua = True
            w = np.zeros(len(t))
            for i in xau:
                w[max(i - 6, 0):i + 7] = 1
            w = gaussian_filter1d(w, 3.0, mode='wrap' if loop else 'nearest')
            for i in np.where(w > 1e-3)[0]:
                A_ = Rt.from_euler('z', SG[side] * 4.0 * w[i], degrees=True).as_matrix()
                ARM[side][i, :3] = Rt.from_matrix(UA0[side].T @ A_ @ UA0[side] @ rm(ARM[side][i, :3])).as_rotvec()
        if not sua:
            break
        KQ = [khung_(i) for i in range(len(t))]
    return t, KQ


# ---------- tiện ích thời gian ----------
def song_(a, b, f, amp, ph=0., mem=.18):
    """Dao động sin trong cửa sổ [a,b], vào ra mềm."""
    return lambda t: amp * np.sin(2 * np.pi * f * (t - a) + ph) * smooth(a, a + mem, t) * (1 - smooth(b - mem, b, t))


def xung(moc):
    """Đường cong khoá (giây, giá trị) làm hàm của t."""
    return lambda t: curve(moc, t)


def cong(*fs):
    return lambda t: sum(f(t) for f in fs)


def K(*m):
    return list(m)


CLIPS = {}


def clip(name):
    def deco(fn):
        CLIPS[name] = fn
        return fn
    return deco


RA = os.environ.get('RA') or os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                          '../../liva-ui/public/animations/lyra')

if __name__ == '__main__':
    import clips_b_ds, clips_b_ds2  # noqa: F401,E401  (đăng ký clip)
    import clips_b as me
    import dung
    dung.RA = RA
    for ten in (sys.argv[1:] or list(me.CLIPS)):
        c = me.CLIPS[ten]()
        t, KQ = me.dung_b(c)
        ghi(ten, c, t, KQ)
        import kiem_b
        bung = sum(me.truoc_bung(N, side) for N in KQ for side in SIDES)
        print(ten, 'truoc_bung=%d/%d' % (bung, len(KQ)), kiem_b.do(ten, c, t, KQ))
