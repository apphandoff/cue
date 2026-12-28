"""Piecewise-affine, material-space deformation with a local rotation prior.
Never render an unsupported triangle by filling it from a global homography."""
import numpy as np
from scipy import sparse
from scipy.sparse.linalg import spsolve
from scipy.spatial import cKDTree
from geometry import norm, project


def signed_area(x, y, z):
    a, b = y-x, z-x
    return a[:,0]*b[:,1]-a[:,1]*b[:,0]


class Grid:
    def __init__(self, origin, dimension=8):
        n = self.n = dimension
        self.count = (n+1)**2
        self.uv = np.mgrid[:n+1,:n+1][::-1].reshape(2,-1).T/n
        self.vertices = project(origin, self.uv)
        i = np.arange(n*n)
        a = i+i//n
        self.cells = np.stack([a,a+1,a+n+2,a+n+1], axis=1)
        self.centers = self.uv[self.cells].mean(1)
        # Opposite edges carry independent per-cell rotation priors. Shared
        # vertices enforce continuity, while adjacent cells can rotate differently.
        end = np.roll(self.cells,-1,axis=1)
        self.edges = sparse.coo_matrix((
            np.tile([-1.,1.],4*n*n),
            (np.repeat(np.arange(4*n*n),2),np.stack([self.cells,end],axis=-1).ravel())),
            shape=(4*n*n,self.count)).tocsr()
        self.rest = (self.edges@self.vertices).reshape(-1,4,2)
        self.areas = self.area(self.vertices)
        self.rest_lengths = np.maximum(1., norm(self.rest))
        self.cur = self.vertices
        self.velocity = None

    def area(self, vertices):
        a,b,c,d = vertices[self.cells].transpose(1,0,2)
        return np.stack([signed_area(a,b,c),signed_area(a,c,d)],-1)

    def barycentric(self, uv):
        # Both triangles use the top-left / bottom-right diagonal.
        loc = np.clip(uv*self.n, 0., self.n)
        cell = np.minimum(loc.astype(int),self.n-1)
        x,y = (loc-cell).T
        weights = np.stack([1-np.maximum(x,y), np.maximum(x-y,0.), np.minimum(x,y), np.maximum(y-x,0.)], -1)
        vertices = self.cells[cell[:,1]*self.n+cell[:,0]]
        return sparse.coo_matrix((weights.ravel(),(np.repeat(np.arange(len(uv)),4),vertices.ravel())),
                                 shape=(len(uv),self.count)).tocsr()

    def rotated(self, vertices):
        current = (self.edges@vertices).reshape(-1,4,2)
        a = np.sum(self.rest*current, axis=(1,2))
        b = np.sum(self.rest[:,:,0]*current[:,:,1]-self.rest[:,:,1]*current[:,:,0],axis=1)
        scale = np.median(norm(current) / self.rest_lengths)
        coef = scale/np.maximum(1e-8,np.hypot(a,b))
        rot = np.stack([a,b,-b,a],-1).reshape(-1,2,2)*coef[:,None,None]
        return (self.rest @ rot).reshape(-1,2)

    def solve(self, uv, observations, hold, dt, pixel):
        data = self.barycentric(uv)
        x = self.cur.copy()
        mu = 0.
        expected = x
        if self.velocity is not None:
            expected = self.cur + self.velocity*dt
            mu = .018 / max(.2, abs(dt)*30)**2
        train = ~hold
        # Start with the last fit moved by robust displacement, never with an
        # independent affine transform pretending to measure the current pose.
        x += np.median((observations-data@x)[train],axis=0)
        stiffness = .10
        reg = stiffness*(self.edges.T@self.edges) + sparse.eye(self.count)*mu
        for _ in range(7):
            residual = norm(data@x-observations)
            weight = np.where(train,np.minimum(1.,1.5*pixel/np.maximum(.01,residual)),0.)
            lhs = data.T @ sparse.diags(weight)
            rhs = lhs@observations + stiffness*self.edges.T@self.rotated(x) + mu*expected
            x = spsolve((lhs@data+reg).tocsc(),rhs)
        residual = norm(data@x-observations)/pixel
        inliers = train & (residual<=2.5)
        support = np.full(self.n**2,np.inf)
        if np.any(inliers):
            support = cKDTree(uv[inliers]).query(self.centers)[0]*self.n
        area = self.area(x)/self.areas
        invalid = (support>1.45) | (np.min(area,axis=-1)<.18)
        confidence = np.asarray(data[inliers].sum(axis=0)).ravel()
        meta = dict(inliers=int(inliers.sum()), heldOut=int(hold.sum()),
                    medianError=float(np.median(residual[train])),
                    heldOutError=float(np.median(residual[hold])) if hold.any() else None,
                    minimumAreaRatio=float(area.min()),invalidCells=np.where(invalid)[0])
        if invalid.any() or inliers.sum()<48 or hold.sum()<6 or meta["heldOutError"]>2. or meta["medianError"]>1.5:
            self.velocity = None
            return None, meta
        if dt:
            self.velocity = (x-self.cur)/dt
        self.cur = x
        return dict(rows=self.n+1, cols=self.n+1,vertices=x,confidence=1.-np.exp(-confidence),
                    invalidCells=np.where(invalid)[0]), meta
