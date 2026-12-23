import json,struct,sys,numpy as np
def load(p):
    b=open(p,'rb').read();n=struct.unpack('<I',b[12:16])[0];return json.loads(b[20:20+n]),b[28+n:]
CT={5121:'u1',5123:'<u2',5125:'<u4',5126:'<f4'}
def acc(j,bn,i):
    a=j['accessors'][i];v=j['bufferViews'][a['bufferView']];c={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4,'MAT4':16}[a['type']];dt=np.dtype(CT[a['componentType']]);st=v.get('byteStride',dt.itemsize*c);o=v.get('byteOffset',0)+a.get('byteOffset',0)
    if st==dt.itemsize*c: x=np.frombuffer(bn,dt,a['count']*c,o).reshape(-1,c)
    else: x=np.stack([np.frombuffer(bn,dt,c,o+k*st) for k in range(a['count'])])
    x=x.astype(float) 
    if a.get('normalized'): x/=np.iinfo(dt).max
    return x
def q2m(q):
    x,y,z,w=q;return np.array([[1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w)],[2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w)],[2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)]])
def rest(j):
    N=j['nodes'];par={c:i for i,n in enumerate(N) for c in n.get('children',[])};M={}
    def w(i):
        if i in M:return M[i]
        n=N[i];m=np.eye(4)
        if 'matrix' in n: m=np.array(n['matrix']).reshape(4,4).T
        else:
            m[:3,:3]=q2m(n.get('rotation',[0,0,0,1]))*np.array(n.get('scale',[1,1,1]));m[:3,3]=n.get('translation',[0,0,0])
        M[i]=w(par[i])@m if i in par else m
        return M[i]
    for i in range(len(N)):w(i)
    return M,par
def luoi(j,bn,M):
    out=[]
    for i,n in enumerate(j['nodes']):
        if 'mesh' not in n or 'skin' not in n: continue
        sk=j['skins'][n['skin']];ib=acc(j,bn,sk['inverseBindMatrices']).reshape(-1,4,4).transpose(0,2,1)
        for pr in j['meshes'][n['mesh']]['primitives']:
            at=pr['attributes'];out.append(dict(ten=n.get('name') or j['meshes'][n['mesh']].get('name'),mat=j['materials'][pr['material']]['name'],V=acc(j,bn,at['POSITION']),J=np.array(sk['joints'])[acc(j,bn,at['JOINTS_0']).astype(int)],JI=acc(j,bn,at['JOINTS_0']).astype(int),W=acc(j,bn,at['WEIGHTS_0']),ib=ib,joints=sk['joints'],F=acc(j,bn,pr['indices']).astype(int).reshape(-1,3) if 'indices' in pr else None))
    return out
if __name__=='__main__':
    j,bn=load(sys.argv[1]);M,par=rest(j);hb=j['extensions']['VRMC_vrm']['humanoid']['humanBones']
    for b in 'hips spine chest upperChest neck head leftShoulder leftUpperArm leftLowerArm leftHand leftMiddleProximal leftMiddleIntermediate leftMiddleDistal leftThumbMetacarpal rightUpperArm rightHand leftUpperLeg leftLowerLeg leftFoot leftToes'.split(): print('%-22s'%b,np.round(M[hb[b]['node']][:3,3],3))
    for m in luoi(j,bn,M):
        T=np.einsum('nij->nij',np.array([M[x] for x in m['joints']])@m['ib']);P=(T[m['JI']]*m['W'][...,None,None]).sum(1);v=np.einsum('nij,nj->ni',P,np.c_[m['V'],np.ones(len(m['V']))])[:,:3];print(m['ten'],m['mat'],len(v),np.round(v.min(0),3),np.round(v.max(0),3))
        hd=np.array([m['joints'].index(hb['head']['node'])]);sel=(m['W']*(m['JI']==hd[0])).sum(1)>.5
        if sel.any():
            h=v[sel];c=h[(abs(h[:,0])<.012)&(h[:,2]>.0)]
            for y in np.arange(1.24,1.46,.01):
                q=c[abs(c[:,1]-y)<.005]
                if len(q):print('   dau y=%.2f zmax=%.3f'%(y,q[:,2].max()),end='')
            print()
        for y in (0.95,1.0,1.03,1.06,1.09,1.12,1.15,1.18):
            q=v[(abs(v[:,1]-y)<.008)&(abs(v[:,0])<.14)]
            if len(q)>5:print('   than y=%.2f'%y,' '.join('x%+.2f:%.3f'%(x,q[abs(q[:,0]-x)<.02][:,2].max()) for x in(-.1,-.06,0,.06,.1) if (abs(q[:,0]-x)<.02).any()))
