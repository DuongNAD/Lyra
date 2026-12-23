"""Thư viện khớp cho bộ dựng clip: khung xương nghỉ của model, IK tay/chân, ngón tay.
Không dùng dữ liệu chuyển động của ai; chỉ đọc khung xương từ tệp VRM chỉ định qua biến VRM."""
import os
import numpy as np
from khung import load, rest

vrm = os.environ['VRM']
D=np.radians;j,_=load(vrm);M,par=rest(j);hb={k:v['node'] for k,v in j['extensions']['VRMC_vrm']['humanoid']['humanBones'].items()}
R0={b:M[n][:3,3] for b,n in hb.items() if b not in('leftEye','rightEye','jaw')}
cha={}
for b in R0:
    n=hb[b];iv={v:k for k,v in hb.items()}
    while n in par:
        n=par[n]
        if n in iv: cha[b]=iv[n];break
thu=[];
def them(b):
    if b in thu:return
    if b in cha:them(cha[b])
    thu.append(b)
for b in R0:them(b)
def rx(a):c,s=np.cos(a),np.sin(a);return np.array([[1,0,0],[0,c,-s],[0,s,c]])
def ry(a):c,s=np.cos(a),np.sin(a);return np.array([[c,0,s],[0,1,0],[-s,0,c]])
def rz(a):c,s=np.cos(a),np.sin(a);return np.array([[c,-s,0],[s,c,0],[0,0,1]])
eu=lambda x,y,z:ry(D(y))@rx(D(x))@rz(D(z))      # x: cúi, y: quay trái, z: nghiêng (bên trái cao lên)
n_=lambda v:np.asarray(v,float)/max(np.linalg.norm(v),1e-12)
def khung(a,b):a=n_(a);b=n_(b-a*(a@b));return np.stack([a,b,np.cross(a,b)],1)
def tu(a0,b0,a,b):return khung(np.asarray(a,float),np.asarray(b,float))@khung(np.asarray(a0,float),np.asarray(b0,float)).T
def ik2(S,W,l1,l2,cuc):
    d=W-S;L=np.linalg.norm(d);L2=min(L,(l1+l2)*.9985);u=d/L;x=(l1*l1-l2*l2+L2*L2)/(2*L2);h=np.sqrt(max(l1*l1-x*x,1e-9));p=n_(cuc-u*(u@cuc));return S+u*x+p*h,S+u*L2,L-L2
con={}
for b_,c_ in cha.items():con.setdefault(c_,[]).append(b_)
class Nguoi:
    def __init__(s):s.G={};s.p={}
    def dat(s,b,G):
        s.G[b]=G
        for c in con.get(b,()):s.p[c]=s.p[b]+G@(R0[c]-R0[b])
    def cuc_bo(s,b,L):s.dat(b,s.G[cha[b]]@L)
dai=lambda a,b:np.linalg.norm(R0[a]-R0[b])
def xoan(R,ax):  # góc xoắn của R quanh trục ax
    q=np.array([1+np.trace(R),*(R[[2,0,1],[1,2,0]]-R[[1,2,0],[2,0,1]])]);return 2*np.arctan2(q[1:]@ax,q[0])
def quay(ax,a):ax=n_(ax);K=np.array([[0,-ax[2],ax[1]],[ax[2],0,-ax[0]],[-ax[1],ax[0],0]]);return np.eye(3)+np.sin(a)*K+(1-np.cos(a))*K@K
def tay(N,s,W,GH,cuc,phan=.55):
    s1=1 if s=='left' else -1;S=N.p[s+'UpperArm'];l1=dai(s+'UpperArm',s+'LowerArm');l2=dai(s+'LowerArm',s+'Hand')
    E,W2,hut=ik2(S,W,l1,l2,np.asarray(cuc,float));d1=E-S;d2=W2-E;h=np.cross(d1,d2)*(-s1)
    N.dat(s+'UpperArm',tu([s1,0,0],[0,1,0],d1,h));g=tu([s1,0,0],[0,1,0],d2,h)
    a=xoan(g.T@GH,np.array([s1,0,0.]));N.tw=getattr(N,'tw',{});N.tw[s]=np.degrees(a)*1.
    N.dat(s+'LowerArm',g@quay([s1,0,0],a*phan));N.dat(s+'Hand',GH);return E,hut
def chan(N,s,A,yaw,cao=0.,mo=6.):
    H=N.p[s+'UpperLeg'];l1=dai(s+'UpperLeg',s+'LowerLeg');l2=dai(s+'LowerLeg',s+'Foot');s1=1 if s=='left' else -1
    F=ry(D(yaw))@rx(D(cao));cuc=ry(D(yaw+s1*(-mo*.0)))@np.array([0,0,1.])
    K,A2,hut=ik2(H,A,l1,l2,cuc);d1=K-H;d2=A2-K;h=np.cross(d1,d2)
    a0=R0[s+'LowerLeg']-R0[s+'UpperLeg'];b0=R0[s+'Foot']-R0[s+'LowerLeg']
    N.dat(s+'UpperLeg',tu(a0,[1,0,0],d1,h));N.dat(s+'LowerLeg',tu(b0,[1,0,0],d2,h));N.dat(s+'Foot',F)
    if s+'Toes' in R0:N.dat(s+'Toes',ry(D(yaw))@rx(D(cao*.15)))
    return hut
def co_chan(s,xz,yaw,cao=0.,goc=None):  # cổ chân khi mũi bàn chân ghim một chỗ trên sàn; `goc`: hướng bàn chân lúc đặt xuống
    f=R0[s+'Foot'];t=R0[s+'Toes'] if s+'Toes' in R0 else f+[0,-.09,.1]
    mui=np.array([xz[0],t[1],xz[1]])+ry(D(yaw if goc is None else goc))@np.array([0,0,t[2]-f[2]])
    return mui+ry(D(yaw))@rx(D(cao))@(f-t)
NG=('Index','Middle','Ring','Little')
def cai_nam(s,gap,xoe):  # ngón cái ôm ngoài đốt giữa ngón trỏ/giữa khi nắm tay: tìm góc bằng dò ngẫu nhiên có hạt cố định
    s1=1 if s=='left' else -1;b=[s+'ThumbMetacarpal',s+'ThumbProximal',s+'ThumbDistal']
    if any(x not in R0 for x in b):return None
    N=Nguoi();N.p[s+'Hand']=R0[s+'Hand'].copy();N.dat(s+'Hand',np.eye(3));ngon(N,s,gap,xoe)
    g=lambda k,a:N.p[s+k+a];I=(g('Index','Intermediate')+g('Index','Distal'))/2;Md=(g('Middle','Intermediate')*.4+g('Middle','Distal')*.6)
    d=n_(R0[b[2]]-R0[b[1]]);lt=np.linalg.norm(R0[b[2]]-R0[b[1]])*.85;k=n_(np.cross(d,n_([0,-.6,-.8])));ng=np.array([0,-1.,0])
    t1=I+np.array([-s1*.012,-.002,.015]);t2=I+np.array([s1*.004,-.004,.011]);rg=np.random.default_rng(3);x=np.full(5,1e-3)
    def f(x):
        w=x[:3];an=np.linalg.norm(w)+1e-9;A=quay(w,an);B=A@quay(k,x[3]);C=B@quay(k,x[4]);p1=R0[b[0]]+A@(R0[b[1]]-R0[b[0]]);p2=p1+B@(R0[b[2]]-R0[b[1]]);p3=p2+C@d*lt
        return 1e4*((p2-t1)@(p2-t1)+1.6*(p3-t2)@(p3-t2))+.6*w@w+.15*(x[3]**2+x[4]**2)+50*(max(-x[3],0)+max(-x[4],0)+max(x[3]-1,0)+max(x[4]-1.2,0)),(A,B,C)
    c=f(x)[0]
    for i in range(5000):
        y=x+rg.normal(size=5)*(.25 if i<1500 else .05);v=f(y)[0]
        if v<c:x,c=y,v
    return b,[quay(x[:3],np.linalg.norm(x[:3])+1e-9),quay(k,x[3]),quay(k,x[4])]
CN={}
def ngon(N,s,gap,xoe=(4,1,-3,-7),cai=(8,20,8,12,16)):
    s1=1 if s=='left' else -1
    for k,g,x in zip(NG,gap,xoe):
        for seg,a in zip(('Proximal','Intermediate','Distal'),g):
            b=s+k+seg
            if b in R0:N.cuc_bo(b,ry(D(s1*-x*(seg=='Proximal')))@rz(D(-s1*a)))
    for b,L in((s+'ThumbMetacarpal',ry(D(-s1*-cai[1]))@rx(D(cai[0]))@rz(D(-s1*cai[2]))),(s+'ThumbProximal',ry(D(s1*cai[3]))),(s+'ThumbDistal',ry(D(s1*cai[4])))):
        if b in R0:N.cuc_bo(b,L)
