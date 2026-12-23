// Bước sau khi dựng clip: chặn cổ tay, cẳng tay, khuỷu trong giới hạn người, ghi đè ngay trong tệp .vrma.
//   node scripts/avatar-clips/chan_khop.mjs <tệp.vrma>...   (Node 22.18+, đọc thẳng tệp TypeScript)
import fs from 'node:fs';
import { CLOSE_HAND_CLIPS, ARM_LIMITS, DEFAULT_ARM_LENGTHS, limitArmTracks } from '../../liva-ui/src/utils/avatarArmLimits.ts';

for (const file of process.argv.slice(2)) {
  const data = fs.readFileSync(file);
  const size = data.readUInt32LE(12);
  const json = JSON.parse(data.subarray(20, 20 + size));
  const bin = 28 + size;
  const bones = json.extensions.VRMC_vrm_animation.humanoid.humanBones;
  const animation = json.animations[0];
  const where = (index) => {
    const a = json.accessors[index];
    const view = json.bufferViews[a.bufferView];
    return { at: bin + (view.byteOffset ?? 0) + (a.byteOffset ?? 0), count: a.count * (a.type === 'VEC4' ? 4 : 1) };
  };
  const read = ({ at, count }) => Array.from({ length: count }, (_, i) => data.readFloatLE(at + i * 4));
  const track = (bone) => {
    const channel = animation.channels.find((c) => c.target.node === bones[bone]?.node && c.target.path === 'rotation');
    if (!channel) return null;
    const sampler = animation.samplers[channel.sampler];
    const out = where(sampler.output);
    return { times: read(where(sampler.input)), values: read(out), out };
  };
  const flex = CLOSE_HAND_CLIPS.has(file.split('/').pop().replace('.vrma', '')) ? ARM_LIMITS.flexClose : ARM_LIMITS.flex;
  const changed = [];
  for (const side of ['left', 'right']) {
    const t = ['UpperArm', 'LowerArm', 'Hand'].map((n) => track(side + n));
    if (t.some((x) => !x)) continue;
    const solved = limitArmTracks(side, t[0], t[1], t[2], DEFAULT_ARM_LENGTHS, flex);
    if (!solved) continue;
    [solved.upper, solved.lower, solved.hand].forEach((s, k) => s.values.forEach((v, i) => data.writeFloatLE(v, t[k].out.at + i * 4)));
    changed.push(side);
  }
  if (changed.length) {
    fs.writeFileSync(file, data);
    console.log(file.split('/').pop(), changed.join('+'));
  }
}
