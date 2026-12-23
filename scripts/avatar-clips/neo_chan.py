#!/usr/bin/env python3
"""Giữ cố định hai bàn chân của một clip vòng lặp ở đúng chỗ của khung 0 (sửa tại chỗ rãnh đùi, cẳng,
   bàn chân; khung 0 không đổi). Cần vì lớp giữ chân trong app bước khi clip đẩy chân quá 1,8 cm.
   VRM=<model.vrm> python3 -B neo_chan.py <clip.vrma>"""
import json, struct, sys, numpy as np
from scipy.spatial.transform import Rotation as Rt
from dung import *

path = sys.argv[1]
raw = bytearray(open(path, 'rb').read())
n = struct.unpack('<I', raw[12:16])[0]
j = json.loads(raw[20:20 + n])
base = 28 + n
an = j['animations'][0]
track = {}
for c in an['channels']:
    acc_i = an['samplers'][c['sampler']]['output']
    a = j['accessors'][acc_i]
    off = base + j['bufferViews'][a['bufferView']].get('byteOffset', 0) + a.get('byteOffset', 0)
    w = 4 if c['target']['path'] == 'rotation' else 3
    track[(j['nodes'][c['target']['node']]['name'], c['target']['path'])] = (off, a['count'], w)


def doc_(key):
    off, cnt, w = track[key]
    return np.frombuffer(bytes(raw[off:off + cnt * w * 4]), '<f4').reshape(cnt, w).astype(float)


Q = {b: doc_((b, 'rotation')) for b in L.thu if (b, 'rotation') in track}
H = doc_(('hips', 'translation'))


def quay_ve(a, b):
    """Phép quay ngắn nhất đưa hướng a về hướng b."""
    a, b = n_(a), n_(b)
    v = np.cross(a, b)
    s = np.linalg.norm(v)
    return np.eye(3) if s < 1e-9 else Rt.from_rotvec(v / s * np.arctan2(s, a @ b)).as_matrix()


dich, moi, hut = {}, {b: Q[b].copy() for s in ('left', 'right') for b in (s + 'UpperLeg', s + 'LowerLeg', s + 'Foot')}, 0.
for i in range(len(H)):
    loc = {b: Rt.from_quat(q[i]).as_matrix() for b, q in Q.items()}
    N = the(loc, R0['hips'] + (H[i] - RG['hips']) / KH)
    for s in ('left', 'right'):
        up, lo, ft = s + 'UpperLeg', s + 'LowerLeg', s + 'Foot'
        h, k, a = N.p[up], N.p[lo], N.p[ft]
        if i == 0:
            dich[s] = (a.copy(), N.G[ft].copy())
        t = dich[s][0]
        l1, l2 = np.linalg.norm(k - h), np.linalg.norm(a - k)
        d = t - h
        D = np.linalg.norm(d)
        D2 = min(D, (l1 + l2) * .99999)
        hut = max(hut, D - D2)
        u = d / D
        x = (l1 * l1 - l2 * l2 + D2 * D2) / (2 * D2)
        # gối giữ nguyên phía gập đang có
        p = n_((k - h) - u * (u @ (k - h)))
        K = h + u * x + p * np.sqrt(max(l1 * l1 - x * x, 0))
        Gu = quay_ve(k - h, K - h) @ N.G[up]
        Gl = quay_ve(a - k, h + u * D2 - K) @ N.G[lo]
        for b, G, cha_G in ((up, Gu, N.G[cha[up]]), (lo, Gl, Gu), (ft, dich[s][1], Gl)):
            q = Rt.from_matrix(cha_G.T @ G).as_quat()
            prev = moi[b][i - 1] if i else Q[b][0]
            moi[b][i] = q if q @ prev >= 0 else -q
for b, q in moi.items():
    off, cnt, w = track[(b, 'rotation')]
    raw[off:off + cnt * w * 4] = np.asarray(q, '<f4').tobytes()
open(path, 'wb').write(raw)
print('khung', len(H), 'hụt tầm chân tối đa %.2f mm' % (hut * 1000))
