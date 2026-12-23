#!/usr/bin/env python3
"""Dựng clip cử chỉ của Lyra bằng tính toán khớp (tư thế gốc = lyra_idle_breathe khung 0).
   VRM=<model.vrm> RA=<thư mục ra> python3 -B dung.py [tên...]  ->  <RA>/<tên>.vrma
   Lưu ý: khung xương ghi BÊN TRONG tệp .vrma (bản 0.2.5, tay ngắn) KHÁC thân dùng để tính khớp (model VRM=,
   hiện là mhjrt10). App đặt lại bàn tay theo thân người dùng bằng khung của thân dựng, ghi tại
   liva-ui/src/utils/avatarHandRetarget.ts (AUTHORING_RIG, AUTHORED_ON_REFERENCE): đổi thân dựng hay thêm
   clip mới thì sửa hai chỗ đó."""
import sys,json,struct,os
from nen import *
FPS=30
PRESET={'happy','angry','sad','relaxed','surprised','neutral','aa','ih','ou','ee','oh','blink','blinkLeft','blinkRight'}
ARM=('UpperArm','LowerArm','Hand')
NG=L.NG
def ngon_bones(s):return [s+f+g for f in NG for g in('Proximal','Intermediate','Distal')]+[s+'Thumb'+g for g in('Metacarpal','Proximal','Distal')]
def curve(keys,t):
    """noi muot don dieu (Fritsch-Carlson), van toc 0 o hai dau; keys=[(giay,gia tri)]"""
    x=np.array([k for k,_ in keys],float);y=np.array([v for _,v in keys],float)
    if y.ndim==1:y=y[:,None];one=True
    else:one=False
    n=len(x);d=np.zeros_like(y)
    if n>2:
        h=np.diff(x)[:,None];s=np.diff(y,axis=0)/h
        for i in range(1,n-1):
            a,b=s[i-1],s[i];w1=2*h[i]+h[i-1];w2=h[i]+2*h[i-1]
            ok=a*b>0;d[i]=np.where(ok,(w1+w2)/(w1/np.where(ok,a,1)+w2/np.where(ok,b,1)),0)
    out=[]
    for u in np.atleast_1d(t):
        if u<=x[0]:out.append(y[0]);continue
        if u>=x[-1]:out.append(y[-1]);continue
        i=np.searchsorted(x,u,'right')-1;h=x[i+1]-x[i];s=(u-x[i])/h
        out.append((2*s**3-3*s**2+1)*y[i]+(s**3-2*s**2+s)*h*d[i]+(-2*s**3+3*s**2)*y[i+1]+(s**3-s**2)*h*d[i+1])
    out=np.array(out)
    return out[:,0] if one else out
def smooth(a,b,x):x=np.clip((x-a)/(b-a),0,1);return x*x*x*(x*(6*x-15)+10)
# ---------- than ----------
def than(c,t):
    g=lambda k:float(c[k](t)) if k in c else 0.
    loc=dict(NEN)
    hips=HIPS+np.array([g('Px'),g('Py'),g('Pz')])
    loc['hips']=eu(g('Pp'),g('Pq'),g('Pr'))@NEN['hips']
    for b,k in(('spine','s'),('chest','c'),('upperChest','u'),('neck','n'),('head','h')):
        loc[b]=eu(g(k+'p'),g(k+'y'),g(k+'r'))@NEN[b]
    for side,s1,k in(('left',1,'L'),('right',-1,'R')):
        loc[side+'Shoulder']=L.rz(np.radians(s1*g('raise'+k)))@L.ry(np.radians(-s1*g('fwd'+k)))@NEN[side+'Shoulder']
    return loc,hips
def quay_ve(a,b):
    """phep quay ngan nhat dua huong a ve huong b"""
    a,b=n_(a),n_(b);v=np.cross(a,b);s=np.linalg.norm(v)
    return np.eye(3) if s<1e-9 else Rt.from_rotvec(v/s*np.arctan2(s,a@b)).as_matrix()
def chan(N,s,lech=None):
    """giu ban chan o cho cua dang dung (cong `lech` khi buoc); goi giu phia gap dang co, nen khung 0 khong doi"""
    up,lo,ft=s+'UpperLeg',s+'LowerLeg',s+'Foot'
    A=N0.p[ft]+(0 if lech is None else lech);H=N.p[up];K0=N.p[lo].copy();A0=N.p[ft].copy();Gu0=N.G[up];Gl0=N.G[lo]
    l1=np.linalg.norm(K0-H);l2=np.linalg.norm(A0-K0)
    d=A-H;D=np.linalg.norm(d);D2=min(D,(l1+l2)*.99999);u=d/D;x=(l1*l1-l2*l2+D2*D2)/(2*D2);p=n_((K0-H)-u*(u@(K0-H)))
    K=H+u*x+p*np.sqrt(max(l1*l1-x*x,0))
    N.dat(up,quay_ve(K0-H,K-H)@Gu0);N.dat(lo,quay_ve(A0-K0,H+u*D2-K)@Gl0);N.dat(ft,N0.G[ft])
    if s+'Toes' in NEN:N.cuc_bo(s+'Toes',NEN[s+'Toes'])
    return D-D2
def nguoi(loc,hips,chan_=True,buoc=None):
    b=buoc or {}
    N=the(loc,hips);N.hut=max(chan(N,'left',b.get('left')),chan(N,'right',b.get('right'))) if chan_ else 0
    return N
# ---------- tay ----------
def ngon_loc(s,sp):
    if sp is None:return {b:NEN[b] for b in ngon_bones(s) if b in NEN}
    s1=1 if s=='left' else -1;N=L.Nguoi();N.p[s+'Hand']=R0[s+'Hand'].copy();N.dat(s+'Hand',np.eye(3))
    om=isinstance(sp.get('c'),str)   # c='om': ngón cái vắt ngoài đốt giữa ngón trỏ/giữa (nắm đấm)
    L.ngon(N,s,sp['g'],sp.get('x',(4,1,-3,-7)),(8,20,8,12,16) if om else sp.get('c',(8,20,8,12,16)))
    ra={b:(N.G[cha[b]].T@N.G[b]) for b in ngon_bones(s) if b in N.G}
    if om:
        k=(s,str(sp['g']))
        if k not in L.CN:L.CN[k]=L.cai_nam(s,sp['g'],sp.get('x',(4,1,-3,-7)))
        ra.update(dict(zip(*L.CN[k])))
    return ra
def diem_tay(s,ten,fl):
    """vi tri (he ban tay) cua diem neo"""
    s1=1 if s=='left' else -1
    if ten=='wrist':return np.zeros(3)
    if ten=='palm':return (R0[s+'MiddleProximal']-R0[s+'Hand'])*.7+np.array([0,-.014,0])
    f=ten if ten!='tip' else 'Index'
    p=R0[s+f+'Proximal']-R0[s+'Hand'];G=np.eye(3)
    for a,b in(('Proximal','Intermediate'),('Intermediate','Distal')):
        G=G@fl[s+f+a];p=p+G@(R0[s+f+b]-R0[s+f+a])
    G=G@fl[s+f+'Distal'];d=R0[s+f+'Distal']-R0[s+f+'Intermediate']
    return p+G@d*.95+G@np.array([0,-.006,0])
def giai(N,s,sp):
    """giai mot tay theo mo ta sp; tra ve {xuong: quay cuc bo}"""
    if 'loc' in sp:   # dáng đã dò sẵn trên lưới (tay đặt lên ức): dùng thẳng góc cục bộ
        return dict({b:(np.array(sp['loc'][b]) if b in sp['loc'] else NEN[b]) for b in [s+a for a in ARM]+[b for b in ngon_bones(s) if b in NEN]},_=(0,0))
    s1=1 if s=='left' else -1
    an=sp.get('neo','upperChest');D=N.G[an]@N0.G[an].T
    T=N.p[an]+D@(np.array(sp['at'],float)-N0.p[an])
    f=n_(D@n_(sp['f']));p=D@n_(sp['p']);p=n_(p-f*(f@p));GH=L.tu([s1,0,0],[0,-1,0],f,p)
    fl=ngon_loc(s,sp.get('ng'))
    W=T-GH@diem_tay(s,sp.get('diem','wrist'),fl)
    S=N.p[s+'UpperArm'];l1=L.dai(s+'UpperArm',s+'LowerArm');l2=L.dai(s+'LowerArm',s+'Hand')
    pole=D@np.array(sp['pole'],float)
    E,W2,hut=L.ik2(S,W,l1,l2,pole)
    for _ in range(12 if 'co' in sp else 0):     # gap co tay khong qua sp['co'] do: keo huong ban tay ve truc cang tay, giai lai
        u=n_(W2-E);a_=np.degrees(np.arccos(np.clip(u@f,-1,1)))
        if a_<=sp['co']:break
        f=Rt.from_rotvec(n_(np.cross(f,u))*np.radians(a_-sp['co']+.5)).apply(f);p=n_(p-f*(f@p));GH=L.tu([s1,0,0],[0,-1,0],f,p)
        W=T-GH@diem_tay(s,sp.get('diem','wrist'),fl);E,W2,hut=L.ik2(S,W,l1,l2,pole)
    for _ in range(10 if 'ngang' in sp else 0):  # bẻ ngang cổ tay không quá sp['ngang'] độ: xoay hướng ngón trong mặt lòng tay
        u=n_(W2-E);lech=np.degrees(np.arctan2(u@np.cross(p,f),u@f))
        if abs(lech)<=sp['ngang']:break
        f=Rt.from_rotvec(p*np.radians(np.sign(lech)*(abs(lech)-sp['ngang']+.5))).apply(f);GH=L.tu([s1,0,0],[0,-1,0],f,p)
        W=T-GH@diem_tay(s,sp.get('diem','wrist'),fl);E,W2,hut=L.ik2(S,W,l1,l2,pole)
    d1=E-S;d2=W2-E;h=np.cross(d1,d2)*(-s1)
    Gu=L.tu([s1,0,0],[0,1,0],d1,h);g=L.tu([s1,0,0],[0,1,0],d2,h)
    a=L.xoan(g.T@GH,np.array([s1,0,0.]));a=(a+np.pi)%(2*np.pi)-np.pi
    Gl=g@L.quay([s1,0,0],a*sp.get('phan',.6))
    out={s+'UpperArm':N.G[cha[s+'UpperArm']].T@Gu,s+'LowerArm':Gu.T@Gl,s+'Hand':Gl.T@GH};out.update(fl)
    out['_']=(hut,np.degrees(a),E,W2)
    return out
TRE={'UpperArm':0.,'LowerArm':.035,'Hand':.07,'Proximal':.09,'Intermediate':.11,'Distal':.13,'Metacarpal':.09}
def tre(b,s):
    for k,v in TRE.items():
        if b.endswith(k) and ('Thumb' not in b or k in('Metacarpal','Proximal','Distal')):
            if b in(s+'UpperArm',s+'LowerArm',s+'Hand') or k not in('UpperArm','LowerArm','Hand'):return v
    return 0.
def co_tay(loc,s,lim,nguong=30.):
    """chuyen phan xoay doc truc qua 35 do sang LowerArm, nen mem goc gap co tay ve <= lim"""
    q=Rt.from_matrix(loc[s+'Hand']).as_quat()
    if q[3]<0:q=-q
    tw=2*np.degrees(np.arctan2(q[0],q[3]));T=Rt.from_euler('x',tw,degrees=True);sw=(T.inv()*Rt.from_quat(q)).as_rotvec()
    du=np.sign(tw)*max(abs(tw)-35,0);a=np.degrees(np.linalg.norm(sw))
    if a>nguong:sw=sw*((nguong+(lim-nguong)*np.tanh((a-nguong)/(lim-nguong)))/a)
    loc[s+'LowerArm']=loc[s+'LowerArm']@Rt.from_euler('x',du,degrees=True).as_matrix()
    loc[s+'Hand']=(Rt.from_euler('x',tw-du,degrees=True)*Rt.from_rotvec(sw)).as_matrix()
def dung(clip):
    T=clip['T'];n=int(round(T*FPS));t=np.arange(n+1)/FPS;c=clip['than']
    cf={k:(v if callable(v) else (lambda u,v=v:curve(v,u)[0])) for k,v in c.items()}
    bones_s={s:[s+a for a in ARM]+[b for b in ngon_bones(s) if b in NEN] for s in('left','right')}
    FK={}
    info=[]
    for s in('left','right'):
        keys=clip['tay'].get(s,[(0,None),(T,None)])
        vals={b:[] for b in bones_s[s]}
        for tk,sp in keys:
            if sp is None:sol={b:NEN[b] for b in bones_s[s]}
            else:
                sol=giai(nguoi(*than(cf,tk)),s,sp);info.append((s,tk,round(float(sol['_'][0])*1000),round(float(sol['_'][1]))))
            for b in bones_s[s]:vals[b].append(Rt.from_matrix(NEN[b].T@sol[b]).as_rotvec())
        for b in bones_s[s]:
            ks=[(tk,v) for (tk,_),v in zip(keys,vals[b])]
            FK[b]=curve(ks,t-tre(b,s)*clip.get('tre',1.))
    KQ=[]
    for i,u in enumerate(t):
        loc,hips=than(cf,u)
        for s in('left','right'):
            for b in bones_s[s]:loc[b]=NEN[b]@Rt.from_rotvec(FK[b][i]).as_matrix()
        buoc={s:np.array([curve(k,u)[0] for k in xyz]) for s,xyz in clip.get('buoc',{}).items()}   # bước chân: (x,y,z) theo thời gian
        N=nguoi(loc,hips,buoc=buoc)
        for s,(a0,a1,b0,b1,sp) in clip.get('cham',[]):   # cua so tiep xuc: giai IK tung khung
            w=smooth(a0,a1,u)*(1-smooth(b0,b1,u))
            if w<=0:continue
            sp_=sp(u) if callable(sp) else sp
            sol=giai(N,s,sp_)
            for b in bones_s[s]:
                d=Rt.from_matrix(loc[b].T@sol[b]).as_rotvec();loc[b]=loc[b]@Rt.from_rotvec(d*w).as_matrix()
            N=nguoi(loc,hips,buoc=buoc)
        if 'co_tay' in clip:
            for s in('left','right'):co_tay(loc,s,*clip['co_tay'])
            N=nguoi(loc,hips,buoc=buoc)
        if 'xoan_ban' in clip:   # cắt phần xoắn bàn quá mức này (chừa chỗ cho lớp đặt lại tay theo thân)
            for s in('left','right'):
                q=Rt.from_matrix(loc[s+'Hand']).as_quat()
                if q[3]<0:q=-q
                tw=2*np.degrees(np.arctan2(q[0],q[3]));du=np.sign(tw)*max(abs(tw)-clip['xoan_ban'],0)
                X=Rt.from_euler('x',du,degrees=True).as_matrix()
                loc[s+'Hand']=loc[s+'Hand']@X.T
            N=nguoi(loc,hips,buoc=buoc)
        for s,giua,rong,do_ in clip.get('dang',[]):   # dạng cánh tay ra quanh `giua` để tay không lướt trước dưới thắt lưng
            x=abs(u-giua)/rong
            if x<1:
                w=1-x*x*(3-2*x)
                loc[s+'UpperArm']=Rt.from_euler('z',(1 if s=='left' else -1)*do_*w,degrees=True).as_matrix()@loc[s+'UpperArm']
                N=nguoi(loc,hips,buoc=buoc)
        # Chân lấy theo kết quả IK trên N, không lấy góc đứng chờ còn trong `loc` (nếu không chân trượt theo hông).
        N.loc={b:v for b,v in loc.items() if not b.endswith(('UpperLeg','LowerLeg','Foot','Toes'))};KQ.append(N)
    return t,KQ,info
RA=os.environ.get('RA','ra')
def ghi(ten,clip,t,KQ):
    bones=[b for b in thu if b in RG]
    ixx={b:i for i,b in enumerate(bones)};nodes=[{'name':b,'translation':[float(v) for v in RG[b]-(RG[cha[b]] if b in cha else 0)]} for b in bones]
    for b in bones:
        if b in cha:nodes[ixx[cha[b]]].setdefault('children',[]).append(ixx[b])
    blob=bytearray();bv=[];ac=[];S=[];C=[]
    def put(x,ty,mm=False):
        x=np.asarray(x,'<f4');bv.append({'buffer':0,'byteOffset':len(blob),'byteLength':x.nbytes});blob.extend(x.tobytes());a={'bufferView':len(bv)-1,'componentType':5126,'count':len(x),'type':ty}
        if mm:a['min']=[float(x.min())];a['max']=[float(x.max())]
        ac.append(a);return len(ac)-1
    ti=put(t,'SCALAR',True)
    def kenh(node,path,x):
        S.append({'input':ti,'output':put(x,'VEC4' if path=='rotation' else 'VEC3'),'interpolation':'LINEAR'});C.append({'sampler':len(S)-1,'target':{'node':node,'path':path}})
    for b in bones:
        q=Rt.from_matrix(np.array([N.loc[b] if b in N.loc else (N.G[cha[b]].T@N.G[b] if b in cha else N.G[b]) for N in KQ])).as_quat()
        for i in range(1,len(q)):
            if q[i]@q[i-1]<0:q[i]=-q[i]
        assert np.isfinite(q).all(),b
        kenh(ixx[b],'rotation',q)
    kenh(ixx['hips'],'translation',np.array([RG['hips']+(N.p['hips']-R0['hips'])*KH for N in KQ]))
    ext={'specVersion':'1.0','humanoid':{'humanBones':{b:{'node':ixx[b]} for b in bones}}}
    roots=[ixx[b] for b in bones if b not in cha];ex={}
    for nm,keys in clip.get('mat',{}).items():
        nodes.append({'name':'Expression_'+nm});k=len(nodes)-1;roots.append(k);ex[nm]={'node':k}
        v=keys(t) if callable(keys) else curve(keys,t)
        kenh(k,'translation',np.c_[np.clip(v,0,1),0*t,0*t])
    if ex:ext['expressions']={'preset':{k:v for k,v in ex.items() if k in PRESET},'custom':{k:v for k,v in ex.items() if k not in PRESET}}
    nhin_=clip.get('nhin') or [(0,0,0),(clip['T'],0,0)]
    if True:                 # (giay, sang trai do, len tren do)
        nodes.append({'name':'LookAt'});k=len(nodes)-1;roots.append(k);ext['lookAt']={'node':k,'offsetFromHeadBone':[0,.06,0]}
        y=curve([(a,b) for a,b,_ in nhin_],t);pt=curve([(a,c) for a,_,c in nhin_],t)
        # Mat di truoc dau 0,1 s. Clip khong co nhin rieng thi mat con giu huong nguoi xem khi dau nghieng.
        tong=lambda a,b,u:(curve(clip['than'][a],u) if a in clip['than'] else 0*u)+(curve(clip['than'][b],u) if b in clip['than'] else 0*u)
        giu=0.0 if 'nhin' in clip else 0.7
        for ten_a,ten_b,dich,dau in (('hy','ny',y,1.0),('hp','np',pt,-1.0)):
            nay=tong(ten_a,ten_b,t);sap=tong(ten_a,ten_b,np.minimum(t+.1,clip['T']))
            dich+=dau*(1.4*(sap-nay)-giu*nay)
        kenh(k,'rotation',Rt.from_euler('YX',np.c_[y,-pt],degrees=True).as_quat())
    gl={'asset':{'version':'2.0','generator':'lyra lam-tu-the.py','copyright':'LIVA/Lyra - tu dung bang tinh toan khop'},'extensionsUsed':['VRMC_vrm_animation'],'extensions':{'VRMC_vrm_animation':ext},'scene':0,'scenes':[{'nodes':roots}],'nodes':nodes,'animations':[{'name':ten,'samplers':S,'channels':C}],'accessors':ac,'bufferViews':bv,'buffers':[{'byteLength':len(blob)}]}
    J=json.dumps(gl,separators=(',',':')).encode();J+=b' '*(-len(J)%4);B=bytes(blob)+b'\0'*(-len(blob)%4)
    os.makedirs(RA,exist_ok=True)
    open(f'{RA}/{ten}.vrma','wb').write(struct.pack('<4sII',b'glTF',2,28+len(J)+len(B))+struct.pack('<I4s',len(J),b'JSON')+J+struct.pack('<I4s',len(B),b'BIN\0')+B)
# ---------- do ----------
from scipy.spatial import cKDTree
def phap(X,sel):
    n=np.zeros_like(X);a,b,c=X[FA[:,0]],X[FA[:,1]],X[FA[:,2]];f=np.cross(b-a,c-a)
    for k in range(3):np.add.at(n,FA[:,k],f)
    return n/np.maximum(np.linalg.norm(n,axis=1),1e-12)[:,None]
TAT=np.ones(len(V),bool)
def xuyen(N):
    """do sau (cm, phan vi 99) cua ban tay + cang tay vao than/dau, va tay nay vao tay kia"""
    X=skin(N,TAT);nm=phap(X,TAT);out={}
    for s in('L','R'):
        q=X[G==s]
        for ten,sel in(('than',(G=='T')),('tay',G==('R' if s=='L' else 'L'))):
            v=X[sel];vn=nm[sel];d,i=cKDTree(v).query(q,k=4,distance_upper_bound=.035)
            ok=np.isfinite(d[:,0]);dep=np.zeros(len(q))
            ii=i[ok];sd=((q[ok][:,None]-v[np.minimum(ii,len(v)-1)])*vn[np.minimum(ii,len(v)-1)]).sum(2)
            sd[~np.isfinite(d[ok])]=-1e-9 if False else np.nan
            dep[ok]=np.maximum(-np.nanmax(sd,axis=1),0)
            out[s+'_'+ten]=round(float(np.sort(dep)[int(.99*(len(dep)-1))])*100,2)
            out[s+'_'+ten+'_gan']=round(float(d[:,0].min())*100,2) if ok.any() else 9.
    return out
def so_do(ten,clip,t,KQ,info):
    bones=[b for b in thu]
    Q=[Rt.from_matrix(np.array([N.loc.get(b,N.G[cha[b]].T@N.G[b] if b in cha else N.G[b]) for N in KQ])) for b in bones]
    jerk=max((np.degrees((q[:-1].inv()*q[1:]).magnitude()).max()/(FPS/60) ,b) for q,b in zip(Q,bones))
    jerk=(float(max(np.degrees((q[:-1].inv()*q[1:]).magnitude()).max()/2 for q in Q)),max(zip([np.degrees((q[:-1].inv()*q[1:]).magnitude()).max() for q in Q],bones))[1])
    foot=max(float(np.linalg.norm(N.p[s+'Foot']-N0.p[s+'Foot'])) for N in KQ for s in('left','right'))*100
    mid={'giay':round(float(t[-1]),2),'goc_doi_lon_nhat_1_60s':round(jerk[0],1),'xuong':jerk[1],'chan_xe_dich_cm':round(foot,3),
         'hut_ik_chan_mm':round(max(N.hut for N in KQ)*1000,1),
         'mat_dinh':{k:round(float(np.max(v(t) if callable(v) else curve(v,t))),2) for k,v in clip.get('mat',{}).items()}}
    def cuc(N,x):return N.loc[x] if x in N.loc else N.G[cha[x]].T@N.G[x]
    def lech(N):return max(float(np.degrees(Rt.from_matrix(NEN[x].T@cuc(N,x)).magnitude())) for x in thu if x in cha)
    mid['khung_dau_lech_idle_do']=round(lech(KQ[0]),2);mid['khung_cuoi_lech_idle_do']=round(lech(KQ[-1]),2)
    xs=[xuyen(KQ[i]) for i in sorted(set(list(range(0,len(KQ),4))+[len(KQ)-1]))]
    mid['xuyen_p99_cm']={k:max(x[k] for x in xs) for k in xs[0] if not k.endswith('gan')}
    mid['xuyen_nen_idle_cm']={k:v for k,v in xuyen(N0x).items() if not k.endswith('gan')}
    return mid
N0x=nguoi(dict(NEN),HIPS)
from clips import CLIPS
from clips_d import CLIPS_D   # ba clip thời tiết dựng lại, thay bản cũ
CLIPS.update(CLIPS_D)
if __name__=='__main__':
    ds=sys.argv[1:] or list(CLIPS)
    res=json.load(open('so-do.json')) if os.path.exists('so-do.json') else {}
    for ten in ds:
        clip=CLIPS[ten];t,KQ,info=dung(clip);ghi(ten,clip,t,KQ);res[ten]=so_do(ten,clip,t,KQ,info)
        print(ten,json.dumps(res[ten]));print('  ik(tay,giay,hut mm,xoan):',info)
    json.dump(res,open('so-do.json','w'),indent=1)
