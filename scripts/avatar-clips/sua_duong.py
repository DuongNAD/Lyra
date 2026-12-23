#!/usr/bin/env python3
"""Sửa đường tay lúc lên và xuống để bàn tay đang di chuyển không đi ngang trước ngực.

    python3 sua_duong.py do  <clip...>     dò độ lệch trên tệp vừa dựng, ghi vào duong_tay.json và vào tệp
    python3 sua_duong.py lai <clip...>     đặt lại độ lệch đã ghi (chạy sau mỗi lần dựng lại clip)

Chỉ cộng một quay nhỏ vào cánh tay trên và độ gập khuỷu quanh những khung đang vi phạm; khung tay đứng yên (dáng giữ) không đổi (cùng luật với
liva-ui/tests/assets/armJointLimits.test.ts, tính trên ba khung tay).
"""
import json, os, re, struct, sys
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation as Rt

HERE = os.path.dirname(os.path.abspath(__file__))
UI = os.path.join(HERE, '..', '..', 'liva-ui')
STORE = os.path.join(HERE, 'duong_tay.json')
def rigs():
    out = []
    for path, name in (('src/utils/avatarHandRetarget.ts', 'AUTHORING_RIG'),
                       ('tests/assets/armJointLimits.test.ts', 'BELLATRIX_025'),
                       ('tests/assets/armJointLimits.test.ts', 'TAYGETA')):
        text = open(os.path.join(UI, path), encoding='utf-8').read()
        body = re.search(r'const %s: HandRig = \{(.*?)\};' % name, text, re.S).group(1)
        out.append({k: np.array(json.loads(v)) for k, v in re.findall(r'(\w+): (\[[^\]]*\])', body)})
    test = open(os.path.join(UI, 'tests/assets/armJointLimits.test.ts'), encoding='utf-8').read()
    body = test[test.index('const CHEST_FRONT'):test.index('const inFrontOfChest')]
    for rig, front in zip(out, re.findall(r': \[([^\]]*)\],', body)):
        rig['front'] = np.array(json.loads('[' + front + ']'))
    return out


def clearance(rig, K):
    """Khe tới mặt ngực (mét), nội suy giữa các bậc 2,5 cm của số đo trong bài test."""
    f = rig['front']
    return K[:, 2] - np.interp((K[:, 1] - rig['spine'][1]) / .025 - .5, np.arange(len(f)), f)


class Clip:
    def __init__(self, name):
        self.path = os.path.join(UI, 'public/animations/lyra', name + '.vrma')
        self.data = bytearray(open(self.path, 'rb').read())
        n = struct.unpack('<I', self.data[12:16])[0]
        j = json.loads(self.data[20:20 + n])
        base = 28 + n
        node = {v['node']: k for k, v in j['extensions']['VRMC_vrm_animation']['humanoid']['humanBones'].items()}
        an = j['animations'][0]

        def span(i):
            a = j['accessors'][i]
            v = j['bufferViews'][a['bufferView']]
            return base + v.get('byteOffset', 0) + a.get('byteOffset', 0), a['count']

        self.at, self.times = {}, None
        for c in an['channels']:
            bone = node.get(c['target']['node'])
            if c['target']['path'] != 'rotation' or not bone:
                continue
            sm = an['samplers'][c['sampler']]
            self.at[bone] = span(sm['output'])
            if bone == 'leftUpperArm':
                o, m = span(sm['input'])
                self.times = np.frombuffer(bytes(self.data[o:o + 4 * m]), '<f4').astype(float)

    def get(self, bone):
        o, m = self.at[bone]
        return np.frombuffer(bytes(self.data[o:o + 16 * m]), '<f4').reshape(-1, 4).astype(float)

    def put(self, bone, q):
        old = self.get(bone)
        q = np.where((np.sum(q * old, 1) < 0)[:, None], -q, q)
        o, m = self.at[bone]
        self.data[o:o + 16 * m] = q.astype('<f4').tobytes()

    def save(self):
        open(self.path, 'wb').write(self.data)


def shifted(U, Lo, side, d):
    """d[n,4]: ba góc quay trong hệ vai (radian) và độ gập thêm ở khuỷu."""
    s = 1 if side == 'left' else -1
    u = Rt.from_rotvec(d[:, :3]) * U
    lo = Rt.from_rotvec(np.outer(-s * d[:, 3], [0, 1, 0])) * Lo
    return u, lo


def knuckles(rig, side, torso, u, lo, h):
    s = 1 if side == 'left' else -1
    q = torso * u
    at = rig[side + 'UpperArm'] + q.apply([s * np.linalg.norm(rig[side + 'LowerArm'] - rig[side + 'UpperArm']), 0, 0])
    q = q * lo
    at = at + q.apply([s * np.linalg.norm(rig[side + 'Hand'] - rig[side + 'LowerArm']), 0, 0])
    q = q * h
    return at + q.apply([s * np.linalg.norm(rig[side + 'MiddleProximal'] - rig[side + 'Hand']), 0, 0])


def judge(rig, K, dt):
    speed = np.r_[0, np.linalg.norm(np.diff(K, axis=0), axis=1) / dt]
    x, y, z = np.abs(K[:, 0]), K[:, 1], K[:, 2]
    zone = (x < .12) & (y > rig['spine'][1] + .02) & (y < rig['upperChest'][1]) & (z > rig['upperChest'][2] + .08)
    return speed, zone & (speed > .2)


def solve(name, side, R):
    c = Clip(name)
    n = len(c.times)
    dt = np.maximum(np.diff(c.times), 1e-3)
    U, Lo, H = (Rt.from_quat(c.get(side + b)) for b in ('UpperArm', 'LowerArm', 'Hand'))
    torso = Rt.identity(n)
    for b in ('hips', 'spine', 'chest', 'upperChest', side + 'Shoulder'):
        if b in c.at and c.at[b][1] == n:
            torso = torso * Rt.from_quat(c.get(b))
    K0 = [knuckles(r, side, torso, U, Lo, H) for r in R]
    bad = np.zeros(n, bool)
    still = np.ones(n, bool)
    for r, K in zip(R, K0):
        speed, b = judge(r, K, dt)
        bad |= b
        still &= speed < .2
    if not bad.any():
        return None
    near = np.zeros(n, bool)
    for i in np.flatnonzero(bad):
        near[max(0, i - 18):i + 19] = True
    free = near.astype(float)
    free[[0, -1]] = 0
    free[still] = 0
    # viền mềm quanh chỗ được sửa
    ramp = free.copy()
    for k in range(1, 6):
        ramp = np.minimum(ramp, np.r_[np.zeros(k), free[:-k]] * min(1, k / 5) + (1 - min(1, k / 5)) * ramp)
        ramp = np.minimum(ramp, np.r_[free[k:], np.zeros(k)] * min(1, k / 5) + (1 - min(1, k / 5)) * ramp)
    ramp[[0, -1]] = 0
    idx = np.flatnonzero(near)
    knots = np.unique(np.r_[np.arange(idx[0], idx[-1] + 1, 3), idx[-1]])
    m = len(knots)

    def delta(v):
        P = v.reshape(m, 4)
        d = np.stack([np.interp(np.arange(n), knots, P[:, k], left=0, right=0) for k in range(4)], 1)
        return d * ramp[:, None]

    def res(v):
        d = delta(v)
        u, lo = shifted(U, Lo, side, d)
        out = []
        for r, K_ in zip(R, K0):
            K = knuckles(r, side, torso, u, lo, H)
            speed = np.r_[0, np.linalg.norm(np.diff(K, axis=0), axis=1) / dt]
            x, y, z = np.abs(K[:, 0]), K[:, 1], K[:, 2]
            sx = np.clip((.132 - x) / .025, 0, None)
            sy = np.clip((r['upperChest'][1] + .012 - y) / .025, 0, None)
            sl = np.clip((y - r['spine'][1]) / .02, 0, None)
            sz = 1  # không cho lách bằng cách ép tay sát thân
            move = np.clip((speed - .14) / .06, 0, 1)
            out.append(np.minimum(np.minimum(sx, sy), sl) * sz * move * 1.6)
            # chỗ còn phải đi ngang ngực thì không được sát thân hơn bản cũ
            out.append(np.clip(np.minimum(clearance(r, K_), .21) - clearance(r, K), 0, None) / .004 * (np.minimum(np.minimum(sx, sy), sl) > 0))
            below = np.clip((.095 - x) / .02, 0, 1) * np.clip((r['spine'][1] - .03 - y) / .02, 0, 1) * np.clip((z - .09) / .02, 0, 1)
            out.append(below * 12)
            step0 = np.linalg.norm(np.diff(K_, axis=0), axis=1)
            step = np.linalg.norm(np.diff(K, axis=0), axis=1)
            out.append(np.clip(step - np.maximum(step0, .028), 0, None) / .006)
        a = np.degrees(np.arccos(np.clip(lo.apply([1 if side == 'left' else -1, 0, 0])[:, 0] * (1 if side == 'left' else -1), -1, 1)))
        out.append(np.clip(a - 141, 0, None) / 3)
        out.append((d[:, :3] / 1.1).ravel() * .16)
        out.append(d[:, 3] / 1.0 * .16)
        out.append(np.diff(d, 2, axis=0).ravel() / .035 * .3)
        return np.concatenate(out)

    s = 1 if side == 'left' else -1
    best = None
    for start in ((0, 0, 0, 0), (0, 0, s * .45, 0), (0, -s * .5, s * .2, 0), (-.5, 0, s * .3, .3)):
        v0 = np.tile(np.array(start, float), m)
        sol = least_squares(res, v0, bounds=(-1.5, 1.5), max_nfev=90, diff_step=1e-4)
        if best is None or sol.cost < best.cost:
            best = sol
    return delta(best.x)


def apply(name, side, d):
    c = Clip(name)
    U, Lo = (Rt.from_quat(c.get(side + b)) for b in ('UpperArm', 'LowerArm'))
    u, lo = shifted(U, Lo, side, d)
    keep = np.abs(d).max(1) < 1e-6
    for bone, new in ((side + 'UpperArm', u.as_quat()), (side + 'LowerArm', lo.as_quat())):
        new[keep] = c.get(bone)[keep]
        c.put(bone, new)
    c.save()


if __name__ == '__main__':
    mode, names = sys.argv[1], sys.argv[2:]
    store = json.load(open(STORE)) if os.path.exists(STORE) else {}
    R = rigs()
    for name in names:
        if mode == 'lai':
            for side, d in store.get(name, {}).items():
                apply(name, side, np.array(d))
            continue
        for side in ('left', 'right'):
            d = solve(name, side, R)
            if d is None:
                continue
            d = np.round(d, 4)
            apply(name, side, d)
            done = np.array(store.get(name, {}).get(side, np.zeros_like(d)))
            store.setdefault(name, {})[side] = (d if done.shape != d.shape else done + d).tolist()
            print(name, side, 'lech toi da %.0f do' % np.degrees(np.abs(d).max()), flush=True)
    if mode == 'do':
        json.dump(store, open(STORE, 'w'), separators=(',', ':'))
