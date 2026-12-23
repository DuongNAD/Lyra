#!/usr/bin/env python3
"""Đo chỗ tay chạm: khe trước miệng, đầu ngón trỏ tới lọn tóc, tay lún tai nghe.
   VRM=<model.vrm> python3 -B kiem.py <clip> ...   (đo trong hệ đầu, theo lưới đã skin)"""
import io, os, sys, numpy as np
from scipy.spatial import cKDTree
from PIL import Image
from dung import *

j_, bn_ = load(VRM)


def mau():
    """Màu vân tại từng đỉnh, cùng thứ tự với V (để tách tóc xanh khỏi tai nghe và da)."""
    tex, out = {}, []
    for n in j_['nodes']:
        if 'mesh' not in n or 'skin' not in n:
            continue
        for pr in j_['meshes'][n['mesh']]['primitives']:
            mi = pr['material']
            if mi not in tex:
                t = j_['materials'][mi]['pbrMetallicRoughness']['baseColorTexture']['index']
                v = j_['bufferViews'][j_['images'][j_['textures'][t]['source']]['bufferView']]
                o = v.get('byteOffset', 0)
                tex[mi] = np.array(Image.open(io.BytesIO(bn_[o:o + v['byteLength']])).convert('RGB'))
            im = tex[mi]
            h, w = im.shape[:2]
            uv = acc(j_, bn_, pr['attributes']['TEXCOORD_0'])
            out.append(im[(uv[:, 1] % 1 * (h - 1)).astype(int), (uv[:, 0] % 1 * (w - 1)).astype(int)])
    return np.concatenate(out).astype(float)


C = mau()
ALL = np.ones(len(V), bool)
X0_ = skin(N0, ALL)
DAU = N0.p['head']
XANH = (C[:, 2] > 150) & (C[:, 2] - C[:, 0] > 45)
TAY_PHAI = G == 'R'
tren = (X0_[:, 1] > DAU[1] - .09) & ~np.isin(G, ['L', 'R', 'Lu', 'Ru'])
TOC = tren & XANH & (X0_[:, 0] < DAU[0] - .02)
# Tai nghe bên phải: khối sáng/xanh ngọc ngoài cùng, ngang tai.
TAI = tren & ~XANH & (X0_[:, 0] < DAU[0] - .11) & (X0_[:, 1] > DAU[1]) & (X0_[:, 1] < DAU[1] + .12)
# Mặt trước: vùng mũi - miệng - cằm.
MAT = tren & (abs(X0_[:, 0] - DAU[0]) < .032) & (X0_[:, 1] > DAU[1] - .03) & (X0_[:, 1] < DAU[1] + .035) & (X0_[:, 2] > DAU[2] + .07)


def he_dau(N, P):
    """Đưa điểm thế giới về hệ đầu của dáng đứng."""
    R = N.G['head'] @ N0.G['head'].T
    return (P - N.p['head']) @ R + DAU


def khe_mat(N):
    """Khe nhỏ nhất (cm) giữa tay phải và mặt theo trục trước-sau; âm là xuyên. None nếu tay không che mặt."""
    h = he_dau(N, skin(N, TAY_PHAI))
    f = X0_[MAT]
    tree = cKDTree(f[:, :2])
    d, i = tree.query(h[:, :2], k=6, distance_upper_bound=.008)
    z = np.where(np.isfinite(d), f[np.minimum(i, len(f) - 1), 2], -9).max(1)
    ok = z > -9
    return float((h[ok, 2] - z[ok]).min() * 100) if ok.sum() > 20 else None


def dau_ngon(N):
    """Đầu ngón trỏ phải (mút đốt cuối)."""
    a = N.p['rightIndexDistal']
    return a + N.G['rightIndexDistal'] @ ((R0['rightIndexDistal'] - R0['rightIndexIntermediate']) * .95)


def cach_toc(N):
    p = he_dau(N, dau_ngon(N)[None])
    return float(cKDTree(X0_[TOC]).query(p)[0][0] * 100)


def lun_tai(N):
    """(khoảng gần nhất cm, số đỉnh tay nằm trong khối tai nghe)."""
    h = he_dau(N, skin(N, TAY_PHAI))
    t = X0_[TAI]
    if not len(t):
        return 9., 0
    d = cKDTree(t).query(h)[0]
    lo, hi = t.min(0), t.max(0)
    trong = ((h > lo + .006) & (h < hi - .006)).all(1) & (d < .012)
    return float(d.min() * 100), int(trong.sum())


if __name__ == '__main__':
    print('dinh toc', TOC.sum(), 'tai nghe', TAI.sum(), 'mat', MAT.sum())
    for ten in sys.argv[1:]:
        t, KQ, _ = dung(CLIPS[ten])
        ds = [(round(float(u), 2), khe_mat(N)) for u, N in zip(t, KQ)]
        ds = [(u, k) for u, k in ds if k is not None]
        if ds:
            print(ten, 'khe mat min %.2f cm tai %.2fs' % (min(k for _, k in ds), min(ds, key=lambda x: x[1])[0]), 'che mat %.1f-%.1fs' % (ds[0][0], ds[-1][0]))
        if ten == 'lyra_tuck_hair':
            for u, N in zip(t, KQ):
                if int(u * 30) % 4 == 0 and .9 < u < 2.9:
                    print('  %.2fs ngon-toc %.2f cm, tai nghe gan nhat %.2f cm, trong %d' % ((u, cach_toc(N)) + lun_tai(N)))
