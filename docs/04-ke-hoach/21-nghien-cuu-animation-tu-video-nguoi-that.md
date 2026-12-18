---
title: "Nghiên cứu: Tripo làm animation thế nào, và cách làm animation mượt từ video người thật"
updated: 2026-12-18
commit: 7c9f5e1a
status: living
---

# Nghiên cứu: animation mượt từ video người thật (18/12/2026)

Tài liệu trả lời câu hỏi chủ dự án đặt ngày `18/12/2026`: *"phân tích gắn xương các video cơ thể người thật trên mạng xem làm sao để làm được animation mượt; tôi đoán là Tripo AI lấy data người về phân tích trọng số tham số gì đó"*. Nội dung gồm ba phần: điều Tripo công bố và điều chỉ là suy luận; các lỗi đã đo trên clip Tripo gắn vào Bellatrix và cách đã sửa; các con đường làm clip mới từ video, kèm license. Cuối tài liệu là đề xuất `R10-1…R10-6` và câu hỏi chờ chủ dự án.

Đây là tài liệu nghiên cứu và đề xuất, chưa có code trong repo. Clip Tripo, model sinh từ Tripo và bộ chuyển clip đều nằm **ngoài git** (thư mục làm việc `nhan-vat-hoan-thien/bellatrix-charakuru/` trên máy Mac của chủ dự án), theo `QD-3D-XIN-1312` và điều khoản Tripo. Mọi số liệu đo trong mục 3 lấy từ các lần chạy ngày `18/12/2026` trên máy đó. Thông tin bên ngoài tra cứu cùng ngày; chỗ nào nguồn không nói rõ thì ghi **chưa xác minh**.

## 1. Trả lời ngắn

- **Câu đoán đúng một phần.** Tripo gọi bộ preset là *"Mocap-Quality"*. Clip có dời trọng tâm, bước ngang, đặt lại chân, nên nhiều khả năng là mocap người thật đã retarget. Tripo **không** công bố nguồn mocap; điểm này **chưa xác minh**.
- **"Trọng số" là skin weight, không phải tham số học từ video.** Auto-rig của Tripo tự sinh xương và tự "weight painting". Nghiên cứu công khai của VAST (công ty làm Tripo) là UniRig và SkinTokens, học skin weight từ **các model 3D đã được rig sẵn** (bộ Rig-XL hơn 14.000 model), không học từ video người. Tripo không nói sản phẩm có dùng đúng hai mô hình này hay không (**chưa xác minh**).
- **Lỗi mình gặp đến từ khác biệt tỉ lệ cơ thể**, không phải do clip "kém". Diễn viên mocap gọn người hơn Bellatrix (áo khoác dày, ngực to), nên tay xuyên ngực và áo. Diễn viên bước và dồn hông, nên hông trôi khỏi khung bán thân của cốc. Chính trang hướng dẫn của Tripo khuyên đổi clip khác khi clip giật, vì *có clip hợp với một số tỉ lệ cơ thể hơn*.
- **Muốn tự làm clip từ video**, pipeline tốt nhất hiện nay (WHAM, GVHMR, FlowHMR) đều dựa trên body model SMPL hoặc SMPL-X. Các body model này **chỉ cho dùng phi thương mại**: đây là rủi ro license lớn nhất. Nguồn an toàn hơn cho Lyra là NVIDIA Kimodo, CMU MoCap, 100STYLE, Mixamo và TDPT với video tự quay (mục 7, 8).

## 2. Tripo: điều công bố và điều suy luận

### 2.1 Điều Tripo nói công khai

| Nguồn | Nội dung |
|---|---|
| [Rigging & Animation](https://www.tripo3d.ai/blog/rigging-animation) | Auto-rig có xương toàn thân và xương tay; 5 preset xương, trong đó có **VRM 1.0**; Text to Motion sinh clip 1–10 s; Multi-stage Motion ghép tối đa 5 đoạn; humanoid tối đa 100.000 tam giác, ở T-pose hoặc A-pose; rig 20 credit, Text to Motion 20 credit, preset thư viện miễn phí |
| [Product doc](https://www.tripo3d.ai/product-doc/studio/module-post-processing/rigging-animation) | Tự sinh xương và tự "weight painting"; không sửa được xương hay weight trong Tripo Studio; clip giật thì thử clip khác vì có clip hợp tỉ lệ cơ thể hơn |
| [Bài cập nhật](https://www.tripo3d.ai/blog/hd-texture-rigging-update) | "Over 100+ New Mocap-Quality Biped Animations"; dùng chữ "mocap-quality", không khẳng định là mocap thật |
| [Bảng giá](https://www.tripo3d.ai/pricing) | Gói Free ghi "Non-Commercial Use", gói Pro trở lên ghi "Commercial Use". Điều khoản này áp vào preset animation đã export thế nào: **chưa xác minh** |

### 2.2 Nghiên cứu công khai của VAST

| Công trình | Nội dung | Code |
|---|---|---|
| [UniRig](https://github.com/VAST-AI-Research/UniRig) (SIGGRAPH 2025) | Transformer sinh cây xương; Bone-Point Cross Attention dự đoán skin weight từng đỉnh; dữ liệu Rig-XL hơn 14.000 model đã rig, kèm bộ VRoid | MIT, GPU CUDA từ 8 GB VRAM |
| [SkinTokens](https://huggingface.co/VAST-AI/SkinTokens) (2026) | Kế nhiệm UniRig: sinh xương và skin weight trong cùng một chuỗi token | MIT |
| [AnimaX](https://arxiv.org/abs/2506.19851) | Video diffusion sinh pose 2D nhiều góc, tam giác hoá rồi IK lên xương bất kỳ; huấn luyện trên 160.000 chuỗi chuyển động đã rig | — |
| [TopoCap](https://arxiv.org/abs/2606.12153) (SIGGRAPH 2026) | Trích chuyển động từ video một camera, retarget sang xương topology bất kỳ, không cần SMPL | Không có link code |

### 2.3 Suy luận (không phải lời Tripo)

- Preset nhiều khả năng là mocap thật đã retarget; nguồn mocap **chưa xác minh**.
- Text to Motion là mô hình sinh; kiến trúc và dữ liệu huấn luyện **chưa xác minh**.
- Sản phẩm có dùng UniRig, SkinTokens hay TopoCap hay không: **chưa xác minh**.

## 3. Lỗi đã đo trên Bellatrix và cách đã sửa (ngoài repo)

Ngày `18/12/2026`, 13 clip Tripo được chuyển sang VRMA cho Bellatrix bằng bộ chuyển `tripo2vrma` (Python, ngoài git). Bộ chuyển có ba bước sửa sau khi retarget. Hai công cụ đo độc lập (cũng ngoài git) đọc lại file VRMA đã xuất.

| Lỗi | Nguyên nhân | Cách sửa trong bộ chuyển | Đo trước → sau |
|---|---|---|---|
| Hông trôi khỏi khung bán thân | Diễn viên bước ngang, dồn hông lên một chân | **Giữ tại chỗ**: bỏ độ trôi cả người theo trung điểm hai bàn chân đã lọc thấp; giữ 40 % lắc hông ngang; khoá bàn chân lúc chạm đất bằng IK hai đốt (giống "Bake Into Pose XZ" của Unity, mục 6) | Hông ngang: `idle` 29,5 → 9,3 cm; `laugh_02` 33,9 → 12,1 cm; `greet_02` 21 → 8,1 cm |
| Tay xuyên ngực, áo trùm lên tay | Thân diễn viên gọn hơn Bellatrix | **Tay tránh thân**: dựng vỏ thân từ lưới `Body` của VRM đích; khung nào cẳng tay hoặc bàn tay lún quá 1 cm thì dời cổ tay (ưu tiên hạ xuống dưới ngực), chấm điểm trên tư thế **sau** IK, làm mượt theo thời gian, chạy hai lượt. Vạt áo lò xo `jk_*` không tính vào vỏ, vì trong app vật chặn của cánh tay tự đẩy vạt ra | Lún lớn nhất (đo trên `mhjrt2`, trước khi phóng ngực): khoanh tay 7,7 → 2,0 cm; giơ ngón cái 8,0 → 0,4 cm |
| Khoanh tay cao ngang đỉnh ngực | Diễn viên gọn ngực nên khoanh cao | **Khoanh tay dưới ngực**: trong đoạn giữ, kéo khuỷu và cổ tay về đích trong khung ngực, đẩy vai ra trước, IK có khung bản lề, xoay bàn tay, co ngón; trộn mượt hai đầu | Trên model ngực to `mhjrt3`: cẳng tay nằm ngay dưới chân ngực, ngực tựa lên tay (ảnh Blender và ảnh app thật) |

Sau cả ba bước, đo lại 13 clip trên model `mhjrt3` (không tính vạt áo lò xo): lún lớn nhất mỗi clip từ 0,5 đến 1,7 cm; chỉ `fold_arms` còn 29 % số khung lún quá 1 cm, `clap` 3 %, các clip khác 0 %.

**Bài học:** phần lớn lỗi nằm ở bước retarget giữa hai cơ thể khác tỉ lệ. Hai hướng nghiên cứu "retarget có ý thức tiếp xúc" và "sửa xuyên sau retarget" (mục 6) giải đúng loại lỗi này; bộ chuyển hiện tại là bản đơn giản của cùng ý tưởng.

## 4. Video một camera → chuyển động 3D

| Mô hình | Đầu ra | Quỹ đạo thế giới / tiếp xúc chân | License |
|---|---|---|---|
| [WHAM](https://github.com/yohanshin/WHAM) | SMPL + root hệ thế giới | Có xác suất chạm đất của chân, giảm trượt chân | Code MIT; cần SMPL |
| [GVHMR](https://github.com/zju3dv/GVHMR) | SMPL-X, hệ thế giới | Xác suất "đứng yên" cho tay, mũi chân, gót, rồi IK | Project Registration License: thương mại chỉ cho sức khoẻ, thể thao, giáo dục múa; **loại trừ** "animation production for entertainment" |
| [TRAM](https://github.com/yufu-wang/tram) | SMPL, hệ thế giới (SLAM tìm camera) | Abstract không nói tiếp xúc chân | Code MIT; cần SMPL |
| [4D-Humans / HMR 2.0](https://github.com/shubham-goel/4D-Humans) | SMPL, theo dõi người | Không nói quỹ đạo thế giới | Code MIT; cần SMPL |
| [CameraHMR](https://github.com/pixelite1201/CameraHMR), [PromptHMR](https://github.com/yufu-wang/PromptHMR), [SMPLer-X](https://github.com/caizhongang/SMPLer-X), [Multi-HMR](https://github.com/naver/multi-hmr) | Họ SMPL/SMPL-X | PromptHMR có quỹ đạo thế giới; các mô hình còn lại không | Phi thương mại |
| [NLF](https://github.com/isarandi/nlf) | Điểm bất kỳ trên cơ thể, fit sang họ SMPL | Không | Code MIT; model chỉ cho "noncommercial research" |
| [SAM 3D Body](https://github.com/facebookresearch/sam-3d-body) | Mesh MHR từ một ảnh | Không | SAM License (phần đã đọc không có giới hạn phi thương mại; cấm dùng quân sự); [MHR](https://github.com/facebookresearch/MHR) Apache-2.0 |
| [FlowHMR](https://github.com/flowhmr/flowhmr) | NPZ/FBX; hậu huấn luyện bằng phần thưởng vật lý | Có ràng buộc vật lý | Code Apache-2.0; weights phi thương mại nhưng [model card](https://huggingface.co/fafsaf1/flowhmr-0.46B) nói **đầu ra dùng thương mại được**; vẫn cần SAM 3D Body và SMPL-H |
| [MotionBERT](https://github.com/Walter0807/MotionBERT) | Pose 3D từ chuỗi khớp 2D | Không | Apache-2.0 |
| [MediaPipe Pose Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker) | 33 điểm; gốc tại giữa hông, không có quỹ đạo | Không | Apache-2.0 |
| [RTMPose / RTMW](https://github.com/open-mmlab/mmpose/tree/main/projects/rtmpose) | Keypoint 2D, RTMW 133 điểm | Không | Apache-2.0; license dữ liệu huấn luyện **chưa xác minh** |
| [HaMeR](https://github.com/geopavlakos/hamer), [WiLoR](https://github.com/rolpotamias/WiLoR) | Bàn tay MANO | — | HaMeR: code MIT, cần MANO; WiLoR: CC BY-NC-ND |

**License body model:** [SMPL](https://smpl.is.tue.mpg.de/modellicense.html), [SMPL-X](https://smpl-x.is.tue.mpg.de/modellicense.html) và [MANO](https://mano.is.tue.mpg.de/license.html) chỉ cho dùng phi thương mại; bản thương mại từng bán qua Meshcapade. Meshcapade đã về Epic Games (công bố `18/02/2026`, [80.lv](https://80.lv/articles/ai-motion-capture-startup-meshcapade-now-part-of-epic-games)); kênh mua license sau thương vụ **chưa xác minh**.

## 5. Công cụ có sẵn biến video thành animation

| Công cụ | Xuất | Làm sạch | Điều khoản |
|---|---|---|---|
| [DeepMotion Animate 3D](https://www.deepmotion.com/animate-3d) | FBX/BVH/GLB; nhận nhân vật VRM | Foot Locking, Physics, Smoothing, mặt và tay | Gói free 60 s/tháng, phi thương mại |
| [Rokoko Vision](https://www.rokoko.com/products/vision) | FBX (BVH cần gói trả phí) | Có bộ lọc làm sạch | Điều khoản thương mại không ghi trên trang |
| [Move One](https://docs.move.ai/knowledge/move-one-pricing) | Một camera | — | Định dạng xuất và điều khoản: **chưa xác minh** |
| [Plask](https://plask.ai/pricing) | FBX/GLB/BVH | — | Điều khoản thương mại gói free không ghi |
| [QuickMagic](https://www.quickmagic.ai/) | FBX, BVH, VMD…, **không có VRM** | Có tay, mặt, làm sạch | Tuỳ gói |
| Radical | — | — | Đã đóng `06/07/2026` ([CG Channel](https://www.cgchannel.com/?p=175200)) |
| [XR Animator](https://github.com/ButzYung/SystemAnimatorOnline) | Trên trình duyệt; avatar VRM; ghi VMD/BVH/glTF (VRMA chỉ nhập) | — | Code CC BY-NC-SA 4.0 |
| [TDPT](https://booth.pm/en/items/5294636) | Webcam hoặc video; VRM 1.0; xuất BVH/VMD/**VRMA** | — | Miễn phí; dữ liệu chuyển động làm ra **được dùng thương mại** (bản quyền video, vũ đạo gốc là chuyện riêng) |
| [bvh2vrma](https://github.com/vrm-c/bvh2vrma) | Chuyển BVH sang VRMA | — | MIT |

## 6. Làm chuyển động mượt và hợp lý

- **Lọc rung:** [One Euro](https://gery.casiez.net/1euro/) (cutoff đổi theo tốc độ, hợp thời gian thực); [Savitzky–Golay](https://docs.scipy.org/doc/scipy/reference/generated/scipy.signal.savgol_filter.html); Butterworth qua [filtfilt](https://docs.scipy.org/doc/scipy/reference/generated/scipy.signal.filtfilt.html) (lọc hai chiều, không lệch pha, hợp xử lý offline). Lọc góc quay nên làm trên quaternion đã chỉnh dấu liên tục hoặc exp-map (suy luận kỹ thuật, không có nguồn).
- **Tiếp xúc chân:** WHAM và GVHMR tự dự đoán tiếp xúc; kỹ thuật kinh điển là [Footskate Cleanup](https://research.cs.wisc.edu/graphics/Gallery/kovar.vol/Cleanup) (IK + điểm đặt chân), dùng được cho chuyển động đã retarget; [Kimodo](https://github.com/nv-tlabs/kimodo) xuất sẵn nhãn tiếp xúc gót và mũi chân.
- **Clip tại chỗ:** Unity coi root là hình chiếu trọng tâm xuống mặt đất, tuỳ chọn "Bake Into Pose XZ" chặn trôi tích luỹ cho idle ([docs](https://docs.unity.com/en-us/engine/current/manual/animation-section/animation-mecanim/avatar-creationand-setup/root-motion)). Bước "giữ tại chỗ" ở mục 3 đi đúng hướng này.
- **Motion prior và vật lý:** [HuMoR](https://arxiv.org/abs/2105.04668) (cần SMPL+H), [RoHM](https://arxiv.org/abs/2401.08570) (CC BY-NC), [PHC](https://github.com/ZhengyiLuo/PHC) (cần Isaac Gym/IsaacLab và SMPL), [PULSE](https://github.com/ZhengyiLuo/PULSE) (không có file LICENSE). Cả nhóm nặng, khó cho đội nhỏ.
- **Retarget khác tỉ lệ, chống xuyên mesh** (đúng lỗi tay xuyên áo): [Contact-Aware Retargeting](https://arxiv.org/abs/2109.07431) (ICCV 2021); [MeshRet](https://github.com/abcyzj/MeshRet) (NeurIPS 2024, MIT); [STaR](https://github.com/XiaohangYang829/STaR) (ICCV 2025, MIT); [ReConForM](https://arxiv.org/abs/2502.21207) (Eurographics 2025, tiếp xúc thưa); [Self-Penetration Repair](https://arxiv.org/abs/2611.09693) (11/2026, hậu xử lý không cần huấn luyện, có tham số độ dày vải, chưa có code).

## 7. Dataset và mô hình sinh chuyển động

| Nguồn | Dùng thương mại? |
|---|---|
| [AMASS](https://amass.is.tue.mpg.de/license.html), [HumanML3D](https://github.com/EricGuo5513/HumanML3D) (dữ liệu từ AMASS), [Motion-X](https://github.com/IDEA-Research/Motion-X), [BEDLAM](https://bedlam.is.tue.mpg.de/license.html), [Bandai Namco Research](https://github.com/BandaiNamcoResearchInc/Bandai-Namco-Research-Motiondataset) | Không |
| [CMU MoCap](http://mocap.cs.cmu.edu/) | **Có**: đưa vào sản phẩm được, cấm bán lại dữ liệu; ngón tay không bắt thật |
| [100STYLE](https://www.ianxmason.com/100style/) | **Có** (CC BY 4.0, phải ghi nguồn) |
| [Mixamo](https://helpx.adobe.com/creative-cloud/faq/mixamo-faq.html) | **Có**, royalty free; phân phối lại file gốc và dùng huấn luyện ML **chưa xác minh** |
| [BONES-SEED](https://bones.studio/info/seed-license) | Chỉ startup doanh thu dưới 1 triệu USD; cấm huấn luyện mô hình sinh |
| [MDM](https://github.com/GuyTevet/motion-diffusion-model), [MoMask](https://github.com/EricGuo5513/momask-codes), [MotionGPT](https://github.com/OpenMotionLab/MotionGPT), [T2M-GPT](https://github.com/Mael-zys/T2M-GPT) | Code có; weights học trên HumanML3D nên rủi ro theo AMASS (suy luận) |
| [HY-Motion 1.0](https://github.com/Tencent-Hunyuan/HY-Motion-1.0) | Có điều kiện: license cộng đồng loại trừ EU/UK/Hàn Quốc, trên 1 triệu MAU phải xin phép; cần GPU từ 24 GB VRAM |
| [Kimodo](https://github.com/nv-tlabs/kimodo) (NVIDIA) | **Có**: [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/) ghi "commercially usable"; xương SOMA 77 khớp; điều khiển bằng text, keyframe, end-effector, đường 2D; khoảng 17 GB VRAM (dưới 3 GB nếu text encoder chạy CPU). Riêng bản SMPL-X dùng license R&D |

## 8. Đề xuất

Mọi mô hình nặng chạy offline trên PC có GPU NVIDIA rồi bake ra VRMA; Pi 5 của cốc chỉ phát lại clip. Mọi clip mới đi qua cùng bước làm sạch của mục 3 và đóng bằng ảnh hoặc video trước/sau (`QD-3D-DEP-1312`).

| Mã | Ưu tiên | Việc | Rủi ro | Điều kiện nghiệm thu |
|---|---|---|---|---|
| R10-1 | P1 | Giữ preset Tripo, chuẩn hoá bộ chuyển `tripo2vrma` (giữ tại chỗ, tay tránh thân, khoanh tay dưới ngực) thành bước bắt buộc trước khi đưa clip vào app; thêm lọc rung filtfilt cho góc quay | License gói Free áp vào preset đã export: **chưa xác minh** (câu C1) | Mỗi clip có số đo hông ngang và lún tay từ công cụ đo độc lập; lún lớn nhất ≤ 2 cm; ảnh hoặc video trước/sau |
| R10-2 | P1 | Thử [Kimodo](https://github.com/nv-tlabs/kimodo) cho clip mới: sinh từ text, ràng buộc root bằng đường 2D để giữ trong khung bán thân, retarget SOMA → VRM, xuất VRMA | Thấp; tuân thủ attribution của NVIDIA Open Model License; cần máy có GPU (câu C2) | Ít nhất 3 clip Kimodo chạy trong app thật, qua cùng bộ đo như R10-1 |
| R10-3 | P2 | Lấy idle, đi lại, cử chỉ từ CMU MoCap, 100STYLE, Mixamo; đổi BVH → VRMA bằng [bvh2vrma](https://github.com/vrm-c/bvh2vrma) hoặc bộ chuyển của mình | Thấp; CMU cấm bán lại dữ liệu, 100STYLE phải ghi nguồn | Mỗi clip ghi nguồn và license trong manifest; qua bộ đo R10-1 |
| R10-4 | P2 | Dùng [TDPT](https://booth.pm/en/items/5294636) với video chủ dự án tự quay, xuất thẳng VRMA, rồi qua bước làm sạch R10-1 | Thấp nếu tự quay; video hay vũ đạo người khác vướng bản quyền (câu C3) | Một clip tự quay chạy trong app thật, có video so với clip Tripo tương đương |
| R10-5 | P3 | GVHMR, WHAM hoặc FlowHMR **chỉ để thử nghiệm, tham chiếu nội bộ** | Cao nếu dùng thương mại (SMPL/SMPL-X/MANO phi thương mại; GVHMR loại trừ animation giải trí) | Không đưa clip từ nhóm này vào sản phẩm |
| R10-6 | P3 | Nếu bước tay tránh thân của R10-1 còn lỗi ở tư thế khó, đọc [STaR](https://github.com/XiaohangYang829/STaR) / [MeshRet](https://github.com/abcyzj/MeshRet) (MIT) để mượn ràng buộc chống xuyên có tính thời gian | Trung bình: cần GPU, phải chuyển xương | Chỉ làm khi có clip cụ thể mà R10-1 không sửa được |

## 9. Câu hỏi chờ chủ dự án

| Mã | Câu hỏi | Vì sao cần |
|---|---|---|
| C1 | Tài khoản Tripo đang ở gói nào? Clip preset có được dùng trong Lyra phát hành hay chỉ để thử? | Gói Free ghi "Non-Commercial"; quyết định R10-1 có đi vào bản phát hành không |
| C2 | Có máy GPU NVIDIA nào (WIN1 hoặc WIN2) chạy được Kimodo (khoảng 17 GB VRAM, hoặc dưới 3 GB khi text encoder chạy CPU) không? | R10-2 cần GPU |
| C3 | Chủ dự án có muốn tự quay video cử chỉ để làm clip riêng cho Lyra không? | R10-4 an toàn license nhất cho cử chỉ riêng |
