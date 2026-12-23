# nen chung: doc tu the idle khung 0, skin luoi, giai IK
import os,json,struct,numpy as np
from scipy.spatial.transform import Rotation as Rt
VRM=os.environ['VRM']
import khop as L
from khung import load,rest,luoi,acc
A=os.path.join(os.path.dirname(os.path.abspath(__file__)),'../../liva-ui/public/animations/lyra/')
R0,cha,eu,n_=L.R0,L.cha,L.eu,L.n_
def doc(f,i=0):
    j,b=load(A+f);an=j['animations'][0];N=j['nodes'];q={};tr={}
    for c in an['channels']:
        v=acc(j,b,an['samplers'][c['sampler']]['output']);nm=N[c['target']['node']].get('name')
        (q if c['target']['path']=='rotation' else tr)[nm]=v[i]
    return j,q,tr
ji,QB,TB=doc('lyra_idle_breathe.vrma')
RG={n['name']:None for n in ji['nodes']}
def _w(i,off):
    n=ji['nodes'][i];p=off+np.array(n.get('translation',[0,0,0]));RG[n['name']]=p
    for c in n.get('children',[]):_w(c,p)
for r in ji['scenes'][0]['nodes']:_w(r,0)
KH=RG['hips'][1]/R0['hips'][1]
thu=[b for b in L.thu if b in QB]
NEN={b:Rt.from_quat(QB[b]).as_matrix() for b in thu}
HIPS=R0['hips']+(TB['hips']-RG['hips'])/KH
def the(loc,hips):
    N=L.Nguoi();N.p['hips']=hips.copy()
    for b in L.thu:
        G=loc.get(b,np.eye(3))
        N.dat(b,N.G[cha[b]]@G if b in cha else G)
    return N
N0=the(NEN,HIPS)
j,bn=load(VRM);M,par=rest(j);iv={v:k for k,v in L.hb.items()}
def goc(n):
    while n not in iv:
        if n not in par:return 'hips'
        n=par[n]
    return iv[n]
ix={b:i for i,b in enumerate(L.thu)};RB=np.array([R0[b] for b in L.thu])
def nhom(b):
    s='L' if b.startswith('left') else 'R' if b.startswith('right') else ''
    if s and any(k in b for k in('Hand','Index','Middle','Ring','Little','Thumb','LowerArm')):return s
    if s and 'UpperArm' in b:return s+'u'
    return 'T'
V=[];BI=[];W=[];G=[];FA=[];off=0
for m in luoi(j,bn,M):
    T=np.array([M[x] for x in m['joints']])@m['ib'];v=np.c_[m['V'],np.ones(len(m['V']))]
    p=np.einsum('nk,nkij,nj->ni',m['W'],T[m['JI']],v)[:,:3]
    jn=[goc(x) for x in m['joints']]
    bi=np.array([ix['head'] if 'Eye' in x else ix.get(x,0) for x in jn])[m['JI']]
    nm=np.array([nhom(x) for x in jn])[m['JI']]
    g=np.full(len(p),'T',dtype='<U2')
    for k in('L','R','Lu','Ru'):g[((m['W']*(nm==k)).sum(1)>(.6 if len(k)==1 else .5))]=k
    jk=np.array([j['nodes'][x].get('name','').startswith('jk_') for x in m['joints']])[m['JI']]
    tg=np.where((m['W']*jk).sum(1)>.3,'S',g)
    if 'air' in (m['ten'] or '') or 'Spring' in m['ten']: tg=np.where(np.isin(tg,['T','S']),'H',tg)
    V.append(p);BI.append(bi);W.append(m['W']);G.append(tg);FA.append(m['F']+off);off+=len(p)
V,BI,W,G,FA=[np.concatenate(x) for x in(V,BI,W,G,FA)]
def skin(N,sel):
    Gm=np.array([N.G.get(b,np.eye(3)) for b in L.thu]);p=np.array([N.p[b] for b in L.thu])
    return np.einsum('nk,nkij,nkj->ni',W[sel],Gm[BI[sel]],V[sel][:,None]-RB[BI[sel]])+np.einsum('nk,nkj->nj',W[sel],p[BI[sel]])
