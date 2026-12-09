"""Multi-angle straight tape detection from the experimental JetRacer notebook."""

def forward_paths(gray, cv, np, previous=None, corners=(), far_local=False):
    if gray is None or gray.ndim != 2 or min(gray.shape) < 64:
        return []
    h0,w0=gray.shape
    w=320; h=max(100,int(round(h0*w/float(w0))))
    im=cv.resize(gray,(w,h),interpolation=cv.INTER_AREA)
    im=cv.blur(im,(3,3))
    ys=np.unique((np.r_[np.linspace(.012,.26,14),np.linspace(.29,.79,17)]*h).astype(np.int32))
    if far_local:
        ys = ys[ys <= .32*h]
    values=im[ys].astype(np.int16)
    # Row-local background: a black stripe can be gray under exposure changes.
    background=np.percentile(values,75,axis=1)
    threshold=background-18
    dark=values <= threshold[:,None]
    if far_local:
        # Compare with pixels beside the tape. A light floor on only one side
        # can otherwise merge the tape and an entire shadow into one dark run.
        closed = cv.morphologyEx(im[ys], cv.MORPH_CLOSE, np.ones((1, 31), np.uint8))
        dark = closed.astype(np.int16)-values >= 14
    valid=np.ones_like(im,dtype=np.uint8)
    # A broad, dense dark quadrilateral is not road tape, including undecoded markers.
    _, binary=cv.threshold(im,0,255,cv.THRESH_BINARY_INV+cv.THRESH_OTSU)
    found=cv.findContours(binary,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)
    for cnt in found[0] if len(found)==2 else found[1]:
        bx,by,bw,bh=cv.boundingRect(cnt)
        if bw<.045*w or bh<min(.045*w,.08*h):continue
        area=cv.contourArea(cnt); hull=cv.convexHull(cnt); ha=cv.contourArea(hull)
        small_compact=(bw>=.045*w and bh>=.045*w and .58<=bw/float(bh)<=1.9
                       and area>=.36*bw*bh and ha>0 and area>=(.50 if by<=1 else .55)*ha)
        if not small_compact and (bw<.18*w or bh<.08*h):continue
        clipped=(bx<=1 or by<=1 or bx+bw>=w-1 or by+bh>=h-1)
        side_clipped=(bx<=.04*w or bx+bw>=.96*w)
        if not small_compact and (area<(.26 if side_clipped else .33 if clipped else .48)*bw*bh or ha<=0 or area<(.48 if side_clipped else .55 if clipped else .67)*ha):continue
        if bh/bw>2.8:continue
        # At a taped junction the forward stripe and its branches can form a
        # single contour. Its hull covers the straight stripe and clean floor.
        if bx <= .05*w and bx+bw >= .95*w and by <= .12*h and by+bh >= h-1:
            middle = binary[(np.array([.26, .36, .46])*h).astype(int)]
            central = middle[:, int(.30*w):int(.70*w)] > 0
            widths = np.count_nonzero(central, axis=1)
            if np.all((widths >= 2) & (widths <= .12*w)):
                continue
        # Keep the actual outline, not a rectangle covering the adjacent departure tape.
        p=hull.reshape(-1,2).astype(float); center=p.mean(axis=0)
        cv.fillConvexPoly(valid,np.round(center+(p-center)*1.04).astype(np.int32),0)
    for poly in corners:
        p=np.asarray(poly,dtype=np.float32).reshape(4,2)*[w/float(w0),h/float(h0)]
        if not np.all(np.isfinite(p)):continue
        center=p.mean(axis=0)
        cv.fillConvexPoly(valid,np.round(center+(p-center)*1.08).astype(np.int32),0)
    # Find broad dark regions even when a marker is only partly visible or not decoded.
    # Merge nearby dark runs only for exclusion, not for line evidence.
    broad=[]; runs=[]
    for k,y in enumerate(ys):
        d=dark[k]; edges=np.flatnonzero(np.diff(np.r_[False,d,False]))
        pairs=list(zip(edges[::2],edges[1::2])); groups=[]
        for a,b in pairs:
            if groups and a-groups[-1][1]<=.055*w:
                groups[-1][1]=b;groups[-1][2]+=b-a
            else:groups.append([a,b,b-a])
        broad.append([(a,b) for a,b,n in groups if b-a>=.20*w and n>=.50*(b-a)])
        choices=[]
        for a,b in pairs:
            x=(a+b-1)*.5; span=b-a
            if not (2<=span<=.15*w and .07*w<x<.93*w):continue
            # Real tape is narrower in the far field, but avoid rejecting thick nearby tape.
            if not valid[y,int(x)] or a<5 or b+5>w:continue
            pad=max(3,min(9,int(span*.45))); gap=2
            if a-gap-pad<0 or b+gap+pad>w:continue
            left=values[k,a-gap-pad:a-gap].mean(); right=values[k,b+gap:b+gap+pad].mean()
            mid=values[k,a:b].mean()
            if min(left,right)-mid<15:continue
            choices.append((x,span))
        runs.append(choices)
    # Suppress narrow black cells inside a large dark marker, even if a row crosses a white cell.
    xs=np.full((len(ys),5),np.nan,dtype=np.float32)
    widths=np.zeros_like(xs)
    for k,choices in enumerate(runs):
        neighbors=[broad[j] for j in range(max(0,k-2),min(len(ys),k+3))]
        clean=choices if far_local else [(x,s) for x,s in choices if sum(any(a-3<=x<=b+3 for a,b in group) for group in neighbors)<(2 if ys[k]<=.30*h else 1)]
        clean=sorted(clean,key=lambda v:abs(v[0]-w/2))[:5]
        if clean:
            xs[k,:len(clean)],widths[k,:len(clean)]=np.asarray(clean).T
    rr,cc=np.where(np.isfinite(xs))
    if len(rr)<5:return []
    x=xs[rr,cc]; y=ys[rr].astype(np.float32)
    a,b=np.where((y[None,:]-y[:,None])>=.08*h)
    if len(a)==0:return []
    slopes=(x[b]-x[a])/(y[b]-y[a]); intercept=x[a]-slopes*y[a]
    keep=np.abs(slopes)<=.62
    slopes=slopes[keep];intercept=intercept[keep]
    if len(slopes)==0:return []
    # Deduplicate the hypothesis grid; evaluate all bands in a single vectorized step.
    keys=np.stack((np.round(slopes/.045),np.round((intercept+slopes*.5*h)/4)),axis=1)
    _,ii=np.unique(keys,axis=0,return_index=True)
    slopes=slopes[ii];intercept=intercept[ii]
    pred=intercept[:,None]+slopes[:,None]*ys[None,:]
    dist=np.abs(pred[:,:,None]-xs[None,:,:]); dist[~np.isfinite(dist)]=1e5
    closest=dist.argmin(axis=2); hit=dist.min(axis=2)<=.018*w
    output=[]
    # contiguous evidence with at most one skipped row (e.g. tape junction).
    # Bound expensive fitting in scenes with clutter. Best support and centrality first.
    ranks=hit.sum(axis=1)-2*np.abs((intercept+slopes*.55*h)/w-.5)-np.abs(slopes)
    for i in np.argsort(-ranks)[:48]:
        rows=np.flatnonzero(hit[i]);groups=np.split(rows,np.where(np.diff(rows)>2)[0]+1)
        for group in groups:
            if len(group)<5:continue
            span_y=ys[group[-1]]-ys[group[0]]
            short_far=span_y<.105*h
            if far_local and span_y < .13*h:continue
            if span_y<.08*h or (short_far and ys[group[-1]]>.30*h):continue
            yy=ys[group].astype(float);xx=xs[group,closest[i,group]].astype(float)
            dy=yy-yy.mean(); m=float(np.dot(dy,xx-xx.mean())/np.dot(dy,dy)); b0=float(xx.mean()-m*yy.mean())
            if abs(m)>.62:continue
            near=2*(m*.70*h+b0)/w-1; far=2*(m*.38*h+b0)/w-1
            # Extrapolated endpoints are for steering only; never pretend pixels were seen there.
            if abs(near)>.80 or abs(far)>.82:continue
            mid=2*(m*.55*h+b0)/w-1
            # Soft continuity, not a lock. Strong fresh central evidence can reacquire after a miss.
            prev=0 if previous is None else .6*abs(mid-.5*(previous['near']+previous['far']))
            resid=float(np.mean(np.abs(xx-(m*yy+b0))))/w
            score=2.1*len(group)/len(ys)+.25*(yy[-1]-yy[0])/h+ .14*yy[-1]/h -1.5*abs(mid)-.55*abs(m)-prev-2*resid
            path=dict(near=float(near),far=float(far),support=int(len(group)),score=float(score),source='ADAPTIVE_TAPE',
                      observed=((float((m*yy[-1]+b0)*w0/w),float(yy[-1]*h0/h)),(float((m*yy[0]+b0)*w0/w),float(yy[0]*h0/h))))
            path['_short_far']=bool(short_far);path['_slope']=m;path['_intercept']=b0;path['_sample_y']=yy;path['_sample_w']=widths[group,closest[i,group]]
            output.append(path)
    result=[]
    for p in sorted(output,key=lambda p:-p['score']):
        if any(abs(p['near']-q['near'])<.09 and abs(p['far']-q['far'])<.09 for q in result):continue
        # Verify the actual segment between sparse scan rows: reject isolated texture/noise.
        ry=np.arange(int(p['_sample_y'][0]),int(p['_sample_y'][-1])+1,2)
        rx=np.rint(p['_slope']*ry+p['_intercept']).astype(np.int32)
        sw=np.interp(ry,p['_sample_y'],p['_sample_w'])
        offset=np.maximum(4,np.rint(sw*.65+2).astype(np.int32))
        if np.any(rx-offset<1) or np.any(rx+offset>=w-1):continue
        mid=im[ry,rx].astype(np.int16)
        left=im[ry,rx-offset].astype(np.int16);right=im[ry,rx+offset].astype(np.int16)
        supported=(np.minimum(left,right)-mid>=12)&(valid[ry,rx]>0)
        if supported.mean()<(.88 if far_local or p['_short_far'] else .72):continue
        for key in ('_short_far','_slope','_intercept','_sample_y','_sample_w'):p.pop(key,None)
        p['continuous']=float(supported.mean())
        result.append(p)
        if len(result)>=5:break
    return result


def choose_forward(paths):
    # Preserve the route heading. No automatic turn just because a side tape exists.
    plausible=[p for p in paths if abs(p['near']-p['far'])<=.42 and abs(.5*(p['near']+p['far']))<=.56]
    return max(plausible,key=lambda p:p['score'],default=None)
