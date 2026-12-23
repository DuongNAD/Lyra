"""Số đo cho đợt B: góc tay, gia tốc tay, đoạn đứng cứng, lệch dáng nghỉ, xuyên lưới."""
import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation as Rt

from dung import FPS, NEN, N0, skin, phap, V, G, cha

from dung import W as TR, BI, j, VRM
import khop as L

ALL = np.ones(len(V), bool)
# tay áo + cẳng tay: đỉnh ăn theo lowerArm nhiều nhất
_CHINH = BI[np.arange(len(BI)), TR.argmax(1)]
CANG = {s: (_CHINH == L.thu.index(n)) for s, n in (('L', 'leftLowerArm'), ('R', 'rightLowerArm'))}


def goc_tay(KQ):
    out = {}
    for s, sg in (('left', 1), ('right', -1)):
        H = np.array([N.loc[s + 'Hand'] for N in KQ])
        Lo = np.array([N.loc[s + 'LowerArm'] for N in KQ])
        d = H @ np.array([sg, 0, 0.])
        side = np.degrees(np.arcsin(np.clip(d[:, 2], -1, 1)))
        flex = np.degrees(np.arctan2(-d[:, 1], d[:, 0] * sg))
        tw = lambda M: (np.degrees(2 * np.arctan2(*Rt.from_matrix(M).as_quat()[:, [0, 3]].T)) + 180) % 360 - 180
        e = np.degrees(np.arccos(np.clip((Lo @ np.array([sg, 0, 0.]))[:, 0] * sg, -1, 1)))
        out[s[0]] = [round(float(np.abs(x).max())) for x in (side, flex, tw(H), tw(Lo), e)]
    return out


def lun(N, rest=None):
    """Độ lún (cm, phân vị 98) của bàn tay + cẳng tay vào thân/tóc/áo, và vào tay kia."""
    X = skin(N, ALL)
    nm = phap(X, ALL)
    out = {}
    for s in 'LR':
        q = X[CANG[s]]
        v, vn = X[np.isin(G, ['T', 'H', 'S']) & ~CANG[s]], nm[np.isin(G, ['T', 'H', 'S']) & ~CANG[s]]
        out[s + '_tayao'] = sau(q, v, vn)
        q = X[G == s]
        for ten, sel in (('than', G == 'T'), ('toc', (G == 'H') | (G == 'S')), ('tay', G == ('R' if s == 'L' else 'L'))):
            v, vn = X[sel], nm[sel]
            out[s + '_' + ten] = sau(q, v, vn)
    return out


def sau(q, v, vn):
    d, i = cKDTree(v).query(q, k=4, distance_upper_bound=.03)
    ok = np.isfinite(d[:, 0])
    dep = np.zeros(len(q))
    if ok.any():
        ii = np.minimum(i[ok], len(v) - 1)
        sd = ((q[ok][:, None] - v[ii]) * vn[ii]).sum(2)
        sd[~np.isfinite(d[ok])] = np.nan
        dep[ok] = np.maximum(-np.nanmax(sd, axis=1), 0)
    return float(np.sort(dep)[int(.98 * (len(dep) - 1))]) * 100


def do(ten, clip, t, KQ, xuyen=True):
    loop = clip.get('loop', False)
    r = {'goc[be,gap,xoanban,sapngua,khuyu]': goc_tay(KQ)}
    W = np.array([[N.p['leftHand'], N.p['rightHand'], N.p['head']] for N in KQ])
    H = np.array([N.p['hips'] for N in KQ])
    v = np.diff(W, axis=0) * FPS
    dv = np.linalg.norm(np.diff(v[:, :2], axis=0), axis=2)
    r['dv_max'] = [round(float(dv.max()), 2), round(float(t[dv.max(1).argmax() + 1]), 2)]
    r['v_dau_cuoi'] = [round(float(np.linalg.norm(v[i, :2], axis=1).max()), 2) for i in (0, -1)]
    # đứng cứng: cả hai cổ tay và đầu (so với hông) dưới 2 cm/s, tính cả xoay đầu và ngón
    rel = np.linalg.norm(np.diff(W - H[:, None], axis=0) * FPS, axis=2)
    fing = np.array([[N.p['leftMiddleDistal'] - N.p['leftHand'], N.p['rightMiddleDistal'] - N.p['rightHand'],
                      N.G['head'] @ np.array([0, 0, .15])] for N in KQ])
    rel = np.maximum(rel, np.linalg.norm(np.diff(fing, axis=0) * FPS, axis=2))
    still = rel.max(1) < .015
    best = run = 0
    at = 0
    for i, s in enumerate(still):
        run = run + 1 if s else 0
        if run > best:
            best, at = run, i - run + 1
    r['cung_s'] = [round(best / FPS, 2), round(at / FPS, 1)]
    r['lech_nghi_do'] = [round(max(float(np.degrees(Rt.from_matrix(NEN[b].T @ N.loc[b]).magnitude()))
                                   for b in N.loc if 'Arm' in b or 'Hand' in b), 1) for N in (KQ[0], KQ[-1])]
    if xuyen:
        base = lun(KQ[0] if loop else N0)
        base = lun(N0)
        worst = {}
        for i in range(0, len(KQ), 3):
            for k, d in lun(KQ[i]).items():
                over = d - base[k]
                if over > worst.get(k, (0, 0))[0]:
                    worst[k] = (over, t[i])
        r['lun_cm'] = {k: (round(float(a), 1), round(float(b), 1)) for k, (a, b) in worst.items() if a > .3}
    return r
