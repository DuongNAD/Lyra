"""Thêm vài nhịp sống nhỏ cho lyra_idle_breathe mà KHÔNG đổi khung 0 (mọi clip lấy khung 0 làm dáng nghỉ).

Đọc bản gốc từ git (chạy lại bao nhiêu lần cũng ra một kết quả), ghi đè số float tại chỗ."""
import json
import os
import struct
import subprocess

import numpy as np
from scipy.spatial.transform import Rotation as Rt

GOC = '8a4a361e5:liva-ui/public/animations/lyra/lyra_idle_breathe.vrma'
DAY = os.path.dirname(os.path.abspath(__file__))
RA = os.path.join(DAY, '../../liva-ui/public/animations/lyra/lyra_idle_breathe.vrma')

# xương -> [(bắt đầu, kết thúc, trục, độ)] cộng thêm quay cục bộ; mỗi nhịp lên xuống mềm (sin bình phương)
NHIP = {
    'head': [(1.8, 5.2, 'y', -9.0), (1.8, 5.2, 'z', 4.0), (7.6, 9.4, 'x', 4.0), (10.4, 14.2, 'y', 8.0), (10.4, 14.2, 'z', -6.0)],
    'neck': [(1.9, 5.3, 'y', -4.0), (10.5, 14.3, 'y', 3.5)],
    'upperChest': [(2.2, 5.6, 'y', -2.0), (6.6, 9.8, 'x', -2.5), (10.8, 14.6, 'y', 2.0)],
    'spine': [(5.8, 10.2, 'z', 1.6)],
    'leftShoulder': [(6.8, 8.6, 'z', 4.0)],
    'rightShoulder': [(6.9, 8.7, 'z', -4.0)],
}


def main():
    data = bytearray(subprocess.check_output(['git', 'show', GOC], cwd=DAY))
    n = struct.unpack('<I', data[12:16])[0]
    j = json.loads(bytes(data[20:20 + n]))
    bin0 = 20 + n + 8

    def cho(i):
        a = j['accessors'][i]
        bv = j['bufferViews'][a['bufferView']]
        nc = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4}[a['type']]
        assert a['componentType'] == 5126 and not bv.get('byteStride')
        off = bin0 + bv.get('byteOffset', 0) + a.get('byteOffset', 0)
        return off, a['count'], nc

    an = j['animations'][0]
    da_sua = set()
    for c in an['channels']:
        ten = j['nodes'][c['target']['node']].get('name')
        if ten not in NHIP or c['target']['path'] != 'rotation':
            continue
        s = an['samplers'][c['sampler']]
        off, cnt, nc = cho(s['output'])
        toff, tcnt, _ = cho(s['input'])
        t = np.frombuffer(bytes(data[toff:toff + 4 * tcnt]), '<f4')
        q = np.frombuffer(bytes(data[off:off + 4 * cnt * nc]), '<f4').reshape(cnt, nc).astype(float)
        them = np.zeros((cnt, 3))
        for a, b, truc, do in NHIP[ten]:
            w = np.clip((t - a) / (b - a), 0, 1)
            them[:, 'xyz'.index(truc)] += do * np.sin(np.pi * w) ** 2
        moi = (Rt.from_quat(q) * Rt.from_rotvec(np.radians(them))).as_quat()
        moi[(moi * q).sum(1) < 0] *= -1
        moi[0] = q[0]
        data[off:off + 4 * cnt * nc] = moi.astype('<f4').tobytes()
        da_sua.add(ten)
    open(RA, 'wb').write(bytes(data))
    print('sửa', sorted(da_sua), 'khung 0 giữ nguyên, dài', float(t[-1]), 's')


if __name__ == '__main__':
    main()
