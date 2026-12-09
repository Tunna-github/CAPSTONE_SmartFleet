"""Budgeted ArUco fallback from the V2.4.1 notebook for marker-only navigation.

Rectified corners are approximate and must never feed metric pose estimation.
"""
import threading
import time

import cv2 as cv
import numpy as np


class AdaptiveDetector:
    def __init__(self, default_detector, max_candidates=3, curve_close_size=3):
        a = cv.aruco
        self.default_detector = default_detector
        self.dictionary = default_detector.dictionary
        # Every ID and every orientation, independent of map/mission/expected ID.
        templates=[]
        for ident in range(50):
            if hasattr(a,'generateImageMarker'):
                tag=a.generateImageMarker(self.dictionary,ident,60)
            else:
                tag=a.drawMarker(self.dictionary,ident,60)
            bits=tag.reshape(6,10,6,10).mean((1,3))>127
            templates.extend(np.rot90(bits,k) for k in range(4))
        self.templates=np.asarray(templates,dtype=bool)
        self.max_candidates=max_candidates
        self.s=144; self.m=36; self.w=self.s+2*self.m
        self.u,self.v=np.meshgrid(np.linspace(0,1,self.s),np.linspace(0,1,self.s))
        self.one_minus_u=1-self.u;self.one_minus_v=1-self.v
        self.axis=np.arange(self.m+self.s*.12,self.m+self.s*.88).astype(int)
        # Geometry is fixed in the rectified 144-pixel coordinate space.
        # Fit the four 1D edges, not four 144x144 polynomial images.
        self.sample_axis=(self.axis-self.m)/float(self.s)
        self.eval_axis=(np.arange(self.s,dtype=np.float64))/self.s
        self.fit_cache={}
        for deg in (1,2,3):
            design=np.vander(self.sample_axis,deg+1)
            evaluate=np.vander(self.eval_axis,deg+1)
            self.fit_cache[deg]=(design,evaluate,np.dot(evaluate,np.linalg.pinv(design)))
        if curve_close_size not in (3,5):raise ValueError('curve_close_size must be 3 or 5')
        self.curve_kernel=np.ones((curve_close_size,curve_close_size),np.uint8)
        self.ker3=np.ones((3,3),np.uint8)
        self.dst=np.float32([[self.m,self.m],[self.m+self.s-1,self.m],
                             [self.m+self.s-1,self.m+self.s-1],[self.m,self.m+self.s-1]])
        self.weights=np.left_shift(np.uint64(1),np.arange(36,dtype=np.uint64)).reshape(6,6)
        # Exact lookup over all 50 IDs and all four rotations, no expected ID prior.
        self.lookup={}
        for i,template in enumerate(self.templates):
            key=int(np.sum(template*self.weights,dtype=np.uint64))
            self.lookup.setdefault(key,[]).append(i)
        self.runner_up=[]
        for i,template in enumerate(self.templates):
            distances=np.count_nonzero(self.templates!=template,axis=(1,2))
            distances[i]=37
            self.runner_up.append(int(distances.min()))

    def edge_samples(self,mask):
        # Same first/last nonzero samples as V2.1, vectorized over rows/columns.
        rows=mask[self.axis,:]
        cols=mask[:,self.axis].T
        row_ok=rows.any(axis=1); col_ok=cols.any(axis=1)
        if row_ok.mean()<.92 or col_ok.mean()<.92:return None
        def endpoints(lines):
            return np.column_stack((lines.argmax(axis=1),lines.shape[1]-1-lines[:,::-1].argmax(axis=1))).astype(np.float64)
        return endpoints(rows),endpoints(cols),row_ok,col_ok

    def fit_edges(self,values,ok,degree):
        design,evaluate,projection=self.fit_cache[degree]
        if ok.all():return np.dot(projection,values)
        # Missing rows: fit both edges together with the valid samples only.
        return np.dot(evaluate,np.linalg.lstsq(design[ok],values[ok],rcond=None)[0])

    @staticmethod
    def order(c):
        p=np.asarray(c,dtype=np.float32).reshape(4,2)
        p=p[np.argsort(np.arctan2(p[:,1]-p[:,1].mean(),p[:,0]-p[:,0].mean()))]
        return np.roll(p,-np.argmin(p.sum(1)),axis=0)

    def decode_exact(self,patch):
        t=cv.threshold(patch,0,255,cv.THRESH_BINARY+cv.THRESH_OTSU)[0]
        cells=patch.reshape(6,24,6,24).transpose(0,2,1,3)[:,:,6:18,6:18].mean((2,3))
        bits=cells>t
        # Strict: all 16 data bits and 20 border bits must match, unique orientation.
        matches=self.lookup.get(int(np.sum(bits*self.weights,dtype=np.uint64)),())
        if len(matches)!=1:return None
        k=matches[0]
        if not bits.any() or np.any(bits[[0,-1],:]) or np.any(bits[:,[0,-1]]): return None
        # Reject weak contrast / threshold-sensitive decodes.
        contrast=float(cells[bits].mean()-cells[~bits].mean())
        split=(cells[bits].mean()+cells[~bits].mean())/2
        margin=min(float((cells[bits]-split).min()),float((split-cells[~bits]).min()))
        if contrast<35 or margin<3: return None
        return {'id':k//4,'rotation':k%4,'bit_errors':0,'contrast':contrast,'margin':margin,'threshold':float(t),
                'runner_up_distance':self.runner_up[k]}

    def curve_candidate(self,gray,corners):
        c=self.order(corners);m,s,w=self.m,self.s,self.w
        H=cv.getPerspectiveTransform(c,self.dst)
        p=cv.warpPerspective(gray,H,(w,w),borderMode=cv.BORDER_REPLICATE)
        t=cv.threshold(p[m:m+s,m:m+s],0,255,cv.THRESH_BINARY+cv.THRESH_OTSU)[0]
        if t>245: return None
        mask=cv.morphologyEx((p<=t).astype(np.uint8),cv.MORPH_CLOSE,self.curve_kernel)
        n,labels,stats,_=cv.connectedComponentsWithStats(mask)
        if n<=1:return None
        # Select connected black structure by overlap with the expected marker ROI,
        # not by ID or a pre-labelled region. Reject huge/small components.
        counts=np.bincount(labels[m:m+s,m:m+s].ravel(),minlength=n);counts[0]=0
        i=int(counts.argmax()); area=int(counts[i]);mask=(labels==i)
        if area<s*s*.25 or area>s*s*.94:return None
        if np.count_nonzero(mask) > s*s*1.25:return None
        samples=self.edge_samples(mask)
        if samples is None:return None
        rows,cols,row_ok,col_ok=samples
        results=[]
        for degree in (1,2,3):
            lr=self.fit_edges(rows,row_ok,degree)
            ab=self.fit_edges(cols,col_ok,degree)
            L,R=lr[:,0,None],lr[:,1,None]
            A,B=ab[None,:,0],ab[None,:,1]
            # Bound extrapolation, reject collapsed/inverted grids.
            if min(L.min(),A.min())<0 or max(R.max(),B.max())>=w:continue
            if min((R-L).min(),(B-A).min())<s*.65 or max((R-L).max(),(B-A).max())>s*1.35:continue
            if max(np.abs(L-m).max(),np.abs(R-(m+s-1)).max(),np.abs(A-m).max(),np.abs(B-(m+s-1)).max())>s*.24:continue
            mx=L*self.one_minus_u+R*self.u;my=A*self.one_minus_v+B*self.v
            q=cv.remap(p,mx.astype(np.float32),my.astype(np.float32),cv.INTER_LINEAR)
            d=self.decode_exact(q)
            if d is None:continue
            d['fit_degree']=degree
            if results and (d['id'],d['rotation'])!=(results[0][0]['id'],results[0][0]['rotation']):return None
            results.append((d,q,mx,my))
            if len(results)==2:break
        if len(results)<2:return None
        d,q,mx,my=max(results,key=lambda r:r[0]['margin'])
        d['fit_degrees']=[r[0]['fit_degree'] for r in results]
        # Backproject corrected outer corners, approximate only.
        points=np.float32([[mx[0,0],my[0,0]],[mx[0,-1],my[0,-1]],
                           [mx[-1,-1],my[-1,-1]],[mx[-1,0],my[-1,0]]]).reshape(1,4,2)
        corrected=cv.perspectiveTransform(points,np.linalg.inv(H))[0]
        # Undo the detected orientation so corners correspond to canonical tag order.
        corrected=np.roll(corrected,d['rotation'],axis=0)
        d['fit_agreement']=2;d['margin']=min(r[0]['margin'] for r in results)
        return d,corrected.reshape(1,4,2),q

    def detect(self, image, first_pass):
        """Use the default detector, then try exact decoding of a rectified grid."""
        gray = np.ascontiguousarray(image, dtype=np.uint8)
        candidates = list(first_pass[2]) if first_pass[2] is not None else []
        corners, ids, rejected = self.default_detector.run(gray)
        if ids is not None and len(ids):
            return corners, ids.flatten().tolist(), 'DEFAULT'
        if rejected is not None:
            candidates.extend(rejected)
        # Recover outer candidates that OpenCV dropped before dictionary decoding.
        # Global dark-component contours are only considered as a fallback.
        _,mask=cv.threshold(gray,0,255,cv.THRESH_BINARY_INV+cv.THRESH_OTSU)
        mask=cv.morphologyEx(mask,cv.MORPH_CLOSE,self.ker3)
        found=cv.findContours(mask,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)
        contours=found[0] if len(found)==2 else found[1]
        for cnt in sorted(contours,key=cv.contourArea,reverse=True)[:4]:
            if cv.contourArea(cnt)<max(1200,gray.size*.012):continue
            hull=cv.convexHull(cnt);per=cv.arcLength(hull,True)
            for eps in (.02,.03,.04,.05,.06,.08):
                approx=cv.approxPolyDP(hull,eps*per,True)
                if len(approx)==4:
                    candidates.append(approx.astype(np.float32).reshape(1,4,2));break
                if len(approx)<4:break
        unique=[];hits=[]
        for c in sorted(candidates,key=lambda x:cv.contourArea(x.reshape(4,2)),reverse=True):
            p=self.order(c);area=cv.contourArea(p)
            if area<max(1200,gray.size*.012) or not cv.isContourConvex(p):continue
            if any(np.sqrt(np.mean((p-old)**2))<7 for old in unique):continue
            if min(np.linalg.norm(p-np.roll(p,1,axis=0),axis=1))<20:continue
            unique.append(p)
            try: result=self.curve_candidate(gray,p)
            except (cv.error,ValueError,np.linalg.LinAlgError):result=None
            if result is not None:hits.append(result)
            if len(unique)>=self.max_candidates:break
        # Conservative: a conflicting/multiple fallback decode is not confirmed.
        if hits and all(h[0]['id']==hits[0][0]['id'] and
                         h[0]['rotation']==hits[0][0]['rotation'] and
                         np.sqrt(np.mean((h[1]-hits[0][1])**2))<12 for h in hits):
            decoded, corners, _ = max(hits, key=lambda hit: hit[0]['margin'])
            return [corners], [decoded['id']], 'CURVE_GRID'
        return [], [], 'REJECTED'


def possible_marker(gray, first):
    rejected=first[2]
    for q in ([] if rejected is None else rejected):
        p=AdaptiveDetector.order(q)
        if (cv.contourArea(p)>=max(1200,gray.size*.012) and cv.isContourConvex(p)
                and np.min(np.linalg.norm(p-np.roll(p,1,axis=0),axis=1))>=20):
            return True
    return False


class BudgetedFallback:
    """Keep one pending frame and one result without blocking the camera loop."""

    def __init__(self, detector, clock=time.monotonic):
        self.detector = detector
        self.clock = clock
        self.condition = threading.Condition()
        self.pending = None
        self.result = None
        self.last_probe = float('-inf')
        self.closed = False
        self.error = None
        self.thread = threading.Thread(target=self.run, name='physical-aruco-fallback')
        self.thread.daemon = True
        self.thread.start()

    def submit(self, gray, first, captured_at):
        candidate = possible_marker(gray, first)
        now = self.clock()
        with self.condition:
            if not candidate:
                if now - self.last_probe < 1 or (self.pending and self.pending[3]):
                    return
                self.last_probe = now
            self.pending = (gray, first, captured_at, candidate)
            self.condition.notify()

    def poll(self):
        with self.condition:
            if self.error:
                raise RuntimeError('ArUco fallback failed: ' + self.error)
            result, self.result = self.result, None
            return result

    def run(self):
        due = 0
        try:
            while True:
                with self.condition:
                    while not self.closed:
                        delay = due - self.clock()
                        if self.pending is not None and delay <= 0:
                            break
                        self.condition.wait(max(.001, delay) if self.pending is not None else None)
                    if self.closed:
                        return
                    gray, first, captured_at, _ = self.pending
                    self.pending = None
                start = self.clock()
                due = start + 1.0 / 6
                if not 0 <= start - captured_at < .25:
                    continue
                corners, ids, method = self.detector.detect(gray, first)
                if 0 <= self.clock() - captured_at < .25:
                    with self.condition:
                        self.result = (captured_at, gray, corners, ids, method)
        except Exception as exc:
            with self.condition:
                self.error = str(exc)

    def close(self):
        with self.condition:
            self.closed = True
            self.pending = None
            self.condition.notify()
        self.thread.join(timeout=2)
