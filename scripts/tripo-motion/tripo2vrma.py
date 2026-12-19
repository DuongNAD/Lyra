"""Chuyển clip ghép chuyển động của Tripo (GLB, tên xương J_Bip_*) sang VRMA cho một VRM đích.

Tệp ra KHÔNG đưa vào git (xem liva-ui/public/animations/tripo/README.md và LICENSE-ASSETS.md).
Chỉ cần numpy. Clip tải về là dữ liệu ngoài, nên chạy bằng `python3 -I`.

Một clip:
    python3 -I scripts/tripo-motion/tripo2vrma.py <clip.glb> <dich.vrm> <ra.vrma>
        [--yaw-deg -90] [--loop-blend-s 0.5] [--keep-s a:b[,c:d...]]
        [--face-from <clip_cu.vrma> [--face-mode stretch|tile]]

Cả bộ theo bảng kê (scripts/tripo-motion/manifest.json):
    python3 -I scripts/tripo-motion/tripo2vrma.py --manifest scripts/tripo-motion/manifest.json \
        --clips-dir <thư mục <preset>.glb> --vrm <model.vrm> --out-dir liva-ui/public/animations/tripo --repo-root .

- --keep-s: giữ các đoạn giây a..b (nhiều đoạn cách nhau dấu phẩy), nối lại và làm mềm 0,4 s ở chỗ nối.
  Dùng để rút clip dài (khoanh tay 17 s) còn đoạn vào + đoạn ra.
- --loop-blend-s: trộn đuôi về đầu cho clip lặp (đứng chờ); để 0 cho cử chỉ chạy một lần.
- --face-from: clip Tripo chỉ có xương thân, không có nét mặt. Tuỳ chọn này chép kênh biểu cảm
  (happy, aa, blink...) và hướng nhìn từ một clip VRMA cũ cùng cử chỉ. stretch: kéo giãn cho khớp độ dài
  (cử chỉ một lần); tile: lặp nguyên nhịp cũ một số nguyên lần (clip lặp, chỗ nối không giật).

Cách làm
- Clip Tripo có tư thế gốc riêng (quay mặt +X, tay chúc 7,5°). VRM đích có tư thế chữ T chuẩn, quay mặt +Z.
- Mỗi khung: tính hướng thế giới G_c(b,t) của từng xương trong clip, xoay cả clip quanh trục Y một góc yaw.
- Căn tư thế gốc: A(b) là phép xoay nhỏ nhất đưa hướng xương lúc nghỉ của VRM đích về hướng xương lúc nghỉ của clip.
- Độ lệch thế giới của VRM đích: N(b,t) = G_c(b,t) * G_c0(b)^-1 * A(b). Xoay cục bộ chuẩn hoá: n = N(cha)^-1 * N(b).
- VRMA ghi bộ xương có xoay nghỉ bằng đơn vị (tư thế chữ T của VRM đích), nên bộ nạp three-vrm-animation dùng thẳng n.
- Hông: độ dời so với lúc nghỉ, nhân tỉ lệ chiều cao hông đích/clip.
"""
import json
import struct
import sys

import numpy as np

J2H = {
    'J_Bip_C_Hips': 'hips', 'J_Bip_C_Spine': 'spine', 'J_Bip_C_Chest': 'chest', 'J_Bip_C_UpperChest': 'upperChest',
    'J_Bip_C_Neck': 'neck', 'J_Bip_C_Head': 'head',
}
for side, s in (('L', 'left'), ('R', 'right')):
    J2H.update({
        f'J_Bip_{side}_Shoulder': f'{s}Shoulder', f'J_Bip_{side}_UpperArm': f'{s}UpperArm', f'J_Bip_{side}_LowerArm': f'{s}LowerArm',
        f'J_Bip_{side}_Hand': f'{s}Hand', f'J_Bip_{side}_UpperLeg': f'{s}UpperLeg', f'J_Bip_{side}_LowerLeg': f'{s}LowerLeg',
        f'J_Bip_{side}_Foot': f'{s}Foot', f'J_Bip_{side}_ToeBase': f'{s}Toes',
        f'J_Bip_{side}_Thumb1': f'{s}ThumbMetacarpal', f'J_Bip_{side}_Thumb2': f'{s}ThumbProximal', f'J_Bip_{side}_Thumb3': f'{s}ThumbDistal',
    })
    for f, F in (('Index', 'Index'), ('Middle', 'Middle'), ('Ring', 'Ring'), ('Little', 'Little')):
        J2H.update({f'J_Bip_{side}_{f}1': f'{s}{F}Proximal', f'J_Bip_{side}_{f}2': f'{s}{F}Intermediate', f'J_Bip_{side}_{f}3': f'{s}{F}Distal'})

# cha theo cây humanoid VRM 1.0 (chỉ các xương dùng ở đây)
PARENT = {'spine': 'hips', 'chest': 'spine', 'upperChest': 'chest', 'neck': 'upperChest', 'head': 'neck'}
CHILD = {'hips': 'spine', 'spine': 'chest', 'chest': 'upperChest', 'upperChest': 'neck', 'neck': 'head'}
for s in ('left', 'right'):
    PARENT.update({f'{s}Shoulder': 'upperChest', f'{s}UpperArm': f'{s}Shoulder', f'{s}LowerArm': f'{s}UpperArm', f'{s}Hand': f'{s}LowerArm',
                   f'{s}UpperLeg': 'hips', f'{s}LowerLeg': f'{s}UpperLeg', f'{s}Foot': f'{s}LowerLeg', f'{s}Toes': f'{s}Foot',
                   f'{s}ThumbMetacarpal': f'{s}Hand', f'{s}ThumbProximal': f'{s}ThumbMetacarpal', f'{s}ThumbDistal': f'{s}ThumbProximal'})
    CHILD.update({f'{s}Shoulder': f'{s}UpperArm', f'{s}UpperArm': f'{s}LowerArm', f'{s}LowerArm': f'{s}Hand', f'{s}Hand': f'{s}MiddleProximal',
                  f'{s}UpperLeg': f'{s}LowerLeg', f'{s}LowerLeg': f'{s}Foot', f'{s}Foot': f'{s}Toes',
                  f'{s}ThumbMetacarpal': f'{s}ThumbProximal', f'{s}ThumbProximal': f'{s}ThumbDistal'})
    for F in ('Index', 'Middle', 'Ring', 'Little'):
        PARENT.update({f'{s}{F}Proximal': f'{s}Hand', f'{s}{F}Intermediate': f'{s}{F}Proximal', f'{s}{F}Distal': f'{s}{F}Intermediate'})
        CHILD.update({f'{s}{F}Proximal': f'{s}{F}Intermediate', f'{s}{F}Intermediate': f'{s}{F}Distal'})


def load(p):
    b = open(p, 'rb').read()
    n = struct.unpack('<I', b[12:16])[0]
    return b, json.loads(b[20:20 + n]), 20 + n + 8


def acc(b, j, b0, i):
    a = j['accessors'][i]
    bv = j['bufferViews'][a['bufferView']]
    nc = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
    assert a['componentType'] == 5126
    s = b0 + bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    return np.frombuffer(b[s:s + a['count'] * nc * 4], dtype='<f4').reshape(a['count'], nc).astype(np.float64)


def q2m(q):
    x, y, z, w = q
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def m2q(m):
    t = np.trace(m)
    if t > 0:
        s = np.sqrt(t + 1.0) * 2
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, 0.25 * s]
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = np.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
        q = [0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s, (m[2, 1] - m[1, 2]) / s]
    elif m[1, 1] > m[2, 2]:
        s = np.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
        q = [(m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s, (m[0, 2] - m[2, 0]) / s]
    else:
        s = np.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
        q = [(m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s, (m[1, 0] - m[0, 1]) / s]
    q = np.array(q)
    return q / np.linalg.norm(q)


def rot_between(a, b):
    """Ma trận xoay nhỏ nhất đưa hướng a về hướng b."""
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v = np.cross(a, b)
    c = float(np.dot(a, b))
    if c > 1 - 1e-9:
        return np.eye(3)
    if c < -1 + 1e-9:
        ax = np.cross(a, [1, 0, 0]) if abs(a[0]) < 0.9 else np.cross(a, [0, 1, 0])
        ax /= np.linalg.norm(ax)
        return 2 * np.outer(ax, ax) - np.eye(3)
    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + vx + vx @ vx / (1 + c)


def interp(t_src, v_src, t_q):
    """Nội suy tuyến tính từng cột của v_src (N×k) tại các thời điểm t_q."""
    return np.stack([np.interp(t_q, t_src, v_src[:, c]) for c in range(v_src.shape[1])], axis=1)


def face_from(old_p, new_t, mode):
    """Lấy kênh nét mặt (biểu cảm preset/custom + hướng nhìn) của một clip VRMA cũ, đặt lên trục thời gian mới.

    mode 'stretch': kéo giãn cả đường cong cho khớp độ dài clip mới (cử chỉ chạy một lần).
    mode 'tile': lặp lại nguyên nhịp cũ cho đủ độ dài (clip lặp, giữ nhịp chớp mắt tự nhiên).
    Trả về (danh sách (loại, tên, trọng số N), hướng nhìn N×4 hoặc None, offsetFromHeadBone hoặc None).
    """
    b3, j3, b03 = load(old_p)
    e3 = j3['extensions']['VRMC_vrm_animation']
    a3 = j3['animations'][0]
    by_node = {}
    d_old = 0.0
    for ch in a3['channels']:
        s = a3['samplers'][ch['sampler']]
        t = acc(b3, j3, b03, s['input'])[:, 0]
        d_old = max(d_old, float(t[-1]))
        by_node[(ch['target']['node'], ch['target']['path'])] = (t, acc(b3, j3, b03, s['output']))
    d_new = float(new_t[-1] - new_t[0])
    rel = new_t - new_t[0]
    if mode == 'stretch':
        t_q = rel * (d_old / d_new)
    else:
        # lặp một số nguyên lần, co giãn nhẹ cho khít độ dài mới → chỗ nối vòng lặp không giật
        period = d_new / max(1, round(d_new / d_old))
        t_q = np.mod(rel, period) * (d_old / period)
        t_q[-1] = d_old
    exprs = []
    for kind in ('preset', 'custom'):
        for name, v in ((e3.get('expressions') or {}).get(kind) or {}).items():
            tr = by_node.get((v['node'], 'translation'))
            if tr is not None:
                exprs.append((kind, name, np.clip(interp(tr[0], tr[1], t_q)[:, 0], 0, 1)))
    look, offset = None, None
    if 'lookAt' in e3:
        tr = by_node.get((e3['lookAt']['node'], 'rotation'))
        if tr is not None:
            q = tr[1].copy()
            for i in range(1, len(q)):
                if np.dot(q[i], q[i - 1]) < 0:
                    q[i] = -q[i]
            look = interp(tr[0], q, t_q)
            look /= np.linalg.norm(look, axis=1, keepdims=True)
        offset = e3['lookAt'].get('offsetFromHeadBone')
    return exprs, look, offset


def parse_keep(spec):
    """'0:4,12:13.6' -> [(0, 4), (12, 13.6)]"""
    return [tuple(float(x) for x in seg.split(':')) for seg in spec.split(',')] if spec else None


def main():
    args = sys.argv[1:]

    def opt(flag, default=None):
        return args[args.index(flag) + 1] if flag in args else default

    if '--manifest' in args:
        # dựng cả bộ theo bảng kê: python3 -I tripo2vrma.py --manifest m.json --clips-dir <thư mục .glb>
        #   --vrm <model.vrm> --out-dir <thư mục ra> [--repo-root .]
        man = json.load(open(opt('--manifest'), encoding='utf-8'))
        clips_dir, out_dir, root = opt('--clips-dir'), opt('--out-dir'), opt('--repo-root', '.')
        missing = []
        for e in man['clips']:
            src = f"{clips_dir}/{e['preset']}.glb"
            try:
                open(src, 'rb').close()
            except OSError:
                missing.append(e['preset'])
                continue
            convert(src, opt('--vrm'), f"{out_dir}/{e['out']}", loop_blend=float(e.get('loopBlendS', 0)),
                    keep=parse_keep(e.get('keepS')),
                    face_p=f"{root}/{e['faceFrom']}" if e.get('faceFrom') else None,
                    face_mode=e.get('faceMode', 'stretch'))
        if missing:
            print('THIẾU clip Tripo (bỏ qua, app dùng clip cũ):', ', '.join(missing))
        return
    face_mode = opt('--face-mode', 'stretch')
    assert face_mode in ('stretch', 'tile'), face_mode
    convert(*args[:3], yaw=float(opt('--yaw-deg', -90.0)), loop_blend=float(opt('--loop-blend-s', 0.5)),
            keep=parse_keep(opt('--keep-s', opt('--trim-s'))), face_p=opt('--face-from'), face_mode=face_mode)


def convert(clip_p, vrm_p, out_p, yaw=-90.0, loop_blend=0.5, keep=None, face_p=None, face_mode='stretch'):
    th = np.radians(yaw)
    C = np.array([[np.cos(th), 0, np.sin(th)], [0, 1, 0], [-np.sin(th), 0, np.cos(th)]])

    # ---- clip ----
    b, j, b0 = load(clip_p)
    N = j['nodes']
    par = {}
    for i, nd in enumerate(N):
        for c in nd.get('children', []):
            par[c] = i
    name2i = {nd.get('name'): i for i, nd in enumerate(N)}
    sk = j['skins'][0]
    ibm = acc(b, j, b0, sk['inverseBindMatrices']).reshape(-1, 4, 4).transpose(0, 2, 1)
    bind = {N[jn]['name']: np.linalg.inv(m) for jn, m in zip(sk['joints'], ibm)}

    an = j['animations'][0]
    tracks = {}
    times = None
    for ch in an['channels']:
        s = an['samplers'][ch['sampler']]
        t = acc(b, j, b0, s['input'])[:, 0]
        if times is None or len(t) > len(times):
            times = t
        tracks[(ch['target']['node'], ch['target']['path'])] = (t, acc(b, j, b0, s['output']))
    joins = []
    dt = float(np.median(np.diff(times)))
    if keep:
        # giữ các đoạn [a, b] giây rồi nối lại (tư thế gốc lấy từ bind, không phụ thuộc khung đầu)
        idxs = [np.where((times >= a - 1e-6) & (times <= b + 1e-6))[0] for a, b in keep]
        joins = [int(x) for x in np.cumsum([len(i) for i in idxs])[:-1]]
        times = np.concatenate([times[i] for i in idxs])
    T = len(times)

    def sample(key, default):
        if key not in tracks:
            return np.tile(np.array(default, dtype=np.float64), (T, 1))
        t, v = tracks[key]
        if len(t) == T and np.allclose(t, times):
            return v
        return np.stack([np.interp(times, t, v[:, k]) for k in range(v.shape[1])], axis=1)

    loc_r = {i: sample((i, 'rotation'), N[i].get('rotation', [0, 0, 0, 1])) for i in range(len(N))}
    loc_t = {i: sample((i, 'translation'), N[i].get('translation', [0, 0, 0])) for i in range(len(N))}

    world_R = {}
    world_P = {}

    def compute(i):
        if i in world_R:
            return
        R = np.array([q2m(q / np.linalg.norm(q)) for q in loc_r[i]])
        P = loc_t[i].copy()
        if i in par:
            compute(par[i])
            pR, pP = world_R[par[i]], world_P[par[i]]
            P = pP + np.einsum('tij,tj->ti', pR, P)
            R = np.einsum('tij,tjk->tik', pR, R)
        world_R[i], world_P[i] = R, P

    for i in range(len(N)):
        compute(i)

    clip_rest_R = {J2H[n]: C @ bind[n][:3, :3] for n in bind if n in J2H}
    clip_rest_P = {J2H[n]: C @ bind[n][:3, 3] for n in bind if n in J2H}
    clip_R = {J2H[N[i]['name']]: np.einsum('ij,tjk->tik', C, world_R[i]) for i in range(len(N)) if N[i].get('name') in J2H}
    clip_P = {J2H[N[i]['name']]: np.einsum('ij,tj->ti', C, world_P[i]) for i in range(len(N)) if N[i].get('name') in J2H}

    # ---- VRM đích: vị trí xương lúc nghỉ ----
    b2, j2, _ = load(vrm_p)
    N2 = j2['nodes']
    par2 = {}
    for i, nd in enumerate(N2):
        for c in nd.get('children', []):
            par2[c] = i
    W2 = {}

    def w2(i):
        if i in W2:
            return W2[i]
        nd = N2[i]
        M = np.eye(4)
        M[:3, :3] = q2m(nd.get('rotation', [0, 0, 0, 1])) * np.array(nd.get('scale', [1, 1, 1]))
        M[:3, 3] = nd.get('translation', [0, 0, 0])
        W2[i] = (w2(par2[i]) @ M) if i in par2 else M
        return W2[i]

    hb = j2['extensions']['VRMC_vrm']['humanoid']['humanBones']
    tgt_P = {h: w2(v['node'])[:3, 3] for h, v in hb.items()}

    bones = [h for h in clip_R if h in tgt_P]
    order = []

    def add(h):
        if h in order or h not in bones:
            return
        if h in PARENT:
            add(PARENT[h])
        order.append(h)

    for h in bones:
        add(h)

    # A(b): căn hướng xương lúc nghỉ đích -> clip
    A = {}
    for h in order:
        c = CHILD.get(h)
        if c and c in tgt_P and c in clip_rest_P:
            A[h] = rot_between(tgt_P[c] - tgt_P[h], clip_rest_P[c] - clip_rest_P[h])
        elif h in PARENT and PARENT[h] in A:
            A[h] = A[PARENT[h]]  # đầu ngón, ngón chân, đầu: theo cha
        else:
            A[h] = np.eye(3)
    # thân trên và đầu: giữ tư thế đứng của VRM đích, chỉ lấy độ lệch (tránh cúi theo tư thế gốc clip)
    for h in ('hips', 'spine', 'chest', 'upperChest', 'neck', 'head'):
        A[h] = np.eye(3)

    Nw = {h: np.einsum('tij,jk,kl->til', clip_R[h], np.linalg.inv(clip_rest_R[h]), A[h]) for h in order}
    local = {}
    for h in order:
        if h in PARENT and PARENT[h] in Nw:
            local[h] = np.einsum('tji,tjk->tik', Nw[PARENT[h]], Nw[h])
        else:
            local[h] = Nw[h]

    hips_scale = tgt_P['hips'][1] / clip_rest_P['hips'][1]
    hips_pos = tgt_P['hips'] + (clip_P['hips'] - clip_rest_P['hips']) * hips_scale

    # trộn đuôi về đầu cho vòng lặp liền (loop_blend giây cuối tiến dần về khung đầu)
    quats = {h: np.array([m2q(m) for m in local[h]]) for h in order}
    for h in order:
        q = quats[h]
        for t in range(1, T):
            if np.dot(q[t], q[t - 1]) < 0:
                q[t] = -q[t]
    if keep:
        # trục thời gian liền mạch, và làm mềm 0,4 s ở mỗi chỗ nối hai đoạn
        times = np.arange(T) * dt
        nbj = max(1, int(round(0.4 / dt)))
        for j0 in joins:
            prev = j0 - 1
            for k in range(min(nbj, T - j0)):
                w = (k + 1) / (nbj + 1)
                w = w * w * (3 - 2 * w)
                for h in order:
                    a0, a1 = quats[h][prev], quats[h][j0 + k]
                    a1 = a1 if np.dot(a0, a1) >= 0 else -a1
                    qq = (1 - w) * a0 + w * a1
                    quats[h][j0 + k] = qq / np.linalg.norm(qq)
                hips_pos[j0 + k] = (1 - w) * hips_pos[prev] + w * hips_pos[j0 + k]
        for h in order:
            q = quats[h]
            for t in range(1, T):
                if np.dot(q[t], q[t - 1]) < 0:
                    q[t] = -q[t]
    if loop_blend > 0:
        nb = int(round(loop_blend / (times[1] - times[0])))
        for k in range(nb):
            t = T - nb + k
            w = (k + 1) / nb
            w = w * w * (3 - 2 * w)
            for h in order:
                a0, a1 = quats[h][t], quats[h][0] * (1 if np.dot(quats[h][t], quats[h][0]) >= 0 else -1)
                qq = (1 - w) * a0 + w * a1
                quats[h][t] = qq / np.linalg.norm(qq)
            hips_pos[t] = (1 - w) * hips_pos[t] + w * hips_pos[0]

    # ---- ghi VRMA ----
    nodes = [{'name': 'Root', 'children': []}]
    idx = {}
    for h in order:
        idx[h] = len(nodes)
        p = PARENT.get(h)
        rel = tgt_P[h] - (tgt_P[p] if p in idx else np.zeros(3))
        nodes.append({'name': h, 'translation': [float(x) for x in rel]})
        parent_i = idx[p] if p in idx else 0
        nodes[parent_i].setdefault('children', []).append(idx[h])
    blob = bytearray()
    views, accs = [], []

    def put(arr, typ, minmax=False):
        arr = np.ascontiguousarray(arr, dtype='<f4')
        while len(blob) % 4:
            blob.append(0)
        off = len(blob)
        blob.extend(arr.tobytes())
        views.append({'buffer': 0, 'byteOffset': off, 'byteLength': arr.nbytes})
        a = {'bufferView': len(views) - 1, 'componentType': 5126, 'count': int(arr.shape[0]), 'type': typ}
        if minmax:
            a['min'] = [float(arr.min())]
            a['max'] = [float(arr.max())]
        accs.append(a)
        return len(accs) - 1

    t_acc = put((times - times[0]).reshape(-1, 1), 'SCALAR', True)
    samplers, channels = [], []
    for h in order:
        samplers.append({'input': t_acc, 'output': put(quats[h], 'VEC4'), 'interpolation': 'LINEAR'})
        channels.append({'sampler': len(samplers) - 1, 'target': {'node': idx[h], 'path': 'rotation'}})
    samplers.append({'input': t_acc, 'output': put(hips_pos, 'VEC3'), 'interpolation': 'LINEAR'})
    channels.append({'sampler': len(samplers) - 1, 'target': {'node': idx['hips'], 'path': 'translation'}})
    # nét mặt: chép từ clip cũ cùng cử chỉ (clip Tripo chỉ có xương thân)
    vrma_ext = {'specVersion': '1.0', 'humanoid': {'humanBones': {h: {'node': idx[h]} for h in order}}}
    scene_nodes = [0]
    face_report = 'không có'
    if face_p:
        exprs, look, offset = face_from(face_p, times, face_mode)
        ex_map = {'preset': {}, 'custom': {}}
        for kind, name, wgt in exprs:
            ni = len(nodes)
            nodes.append({'name': f'Expression_{name}', 'translation': [0.0, 0.0, 0.0]})
            scene_nodes.append(ni)
            ex_map[kind][name] = {'node': ni}
            vals = np.zeros((len(wgt), 3))
            vals[:, 0] = wgt
            samplers.append({'input': t_acc, 'output': put(vals, 'VEC3'), 'interpolation': 'LINEAR'})
            channels.append({'sampler': len(samplers) - 1, 'target': {'node': ni, 'path': 'translation'}})
        vrma_ext['expressions'] = ex_map
        if look is not None:
            ni = len(nodes)
            nodes.append({'name': 'LookAt', 'rotation': [0.0, 0.0, 0.0, 1.0]})
            scene_nodes.append(ni)
            vrma_ext['lookAt'] = {'node': ni, **({'offsetFromHeadBone': offset} if offset else {})}
            samplers.append({'input': t_acc, 'output': put(look, 'VEC4'), 'interpolation': 'LINEAR'})
            channels.append({'sampler': len(samplers) - 1, 'target': {'node': ni, 'path': 'rotation'}})
        face_report = f"{face_mode} từ {face_p.rsplit('/', 1)[-1]}: " + ', '.join(
            f'{n} max {float(w.max()):.2f}' for _, n, w in exprs) + (' + hướng nhìn' if look is not None else '')
    while len(blob) % 4:
        blob.append(0)
    gl = {
        # Giữ nguyên dấu nguồn gốc của tệp Tripo (ToS 3.2 cấm gỡ nhãn/metadata nguồn gốc của Output).
        'asset': {'version': '2.0',
                  'generator': f"lyra tripo2vrma <- {(j.get('asset') or {}).get('generator', 'không rõ')}",
                  'copyright': 'Chuyển động mẫu của Tripo Studio (Holymolly), ghép lên VRM đích; Paid Output theo ToS Tripo 13/11/2026 mục 5.2.2; không thuộc MIT/Apache của LIVA',
                  **({'extras': j['asset']['extras']} if (j.get('asset') or {}).get('extras') else {})},
        **({'extras': j['extras']} if j.get('extras') else {}),
        'extensionsUsed': ['VRMC_vrm_animation'],
        'extensions': {'VRMC_vrm_animation': vrma_ext},
        'scene': 0, 'scenes': [{'nodes': scene_nodes}], 'nodes': nodes,
        'animations': [{'name': out_p.rsplit('/', 1)[-1].rsplit('.', 1)[0], 'channels': channels, 'samplers': samplers}],
        'buffers': [{'byteLength': len(blob)}], 'bufferViews': views, 'accessors': accs,
    }
    js = json.dumps(gl, separators=(',', ':')).encode()
    js += b' ' * ((4 - len(js) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(blob)
    with open(out_p, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, total))
        f.write(struct.pack('<II', len(js), 0x4E4F534A))
        f.write(js)
        f.write(struct.pack('<II', len(blob), 0x004E4942))
        f.write(blob)

    # báo cáo
    def ang(q):
        return np.degrees(2 * np.arccos(np.clip(np.abs(q[:, 3]), 0, 1)))
    print(f'{out_p}: {len(order)} xương, {T} khung, {times[-1] - times[0]:.2f} s, tỉ lệ hông {hips_scale:.3f}')
    print(f'  nét mặt: {face_report}')
    rng = sorted(((h, float(ang(quats[h]).max() - ang(quats[h]).min())) for h in order), key=lambda x: -x[1])
    print('  biên độ xoay lớn nhất (°):', [(h, round(r, 1)) for h, r in rng[:10]])
    print('  hông dời (cm) x,y,z:', np.round((hips_pos.max(0) - hips_pos.min(0)) * 100, 1).tolist())
    gap = max(float(np.degrees(2 * np.arccos(min(1, abs(float(np.dot(quats[h][0], quats[h][-1]))))))) for h in order)
    print(f'  lệch đầu-cuối vòng lặp lớn nhất: {gap:.2f}°')
    for h in ('leftUpperArm', 'rightUpperArm', 'leftLowerArm'):
        if h in order:
            d = np.einsum('ij,j->i', Nw[h][0], (tgt_P[CHILD[h]] - tgt_P[h]) / np.linalg.norm(tgt_P[CHILD[h]] - tgt_P[h]))
            print(f'  khung đầu {h} hướng: {np.round(d, 2).tolist()}')


if __name__ == "__main__":
    main()
