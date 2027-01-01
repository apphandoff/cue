// Column-major doubles for local projection and shutter derivatives.
// Short-lived matrices never need a separately allocated ArrayBuffer.
export type M4 = number[];

export function ident(): M4 { return [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]; }
export function mul(a: M4, b: M4): M4 {
  const o = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
export function chain(...ms: M4[]): M4 { return ms.length?ms.reduce(mul):ident(); }
export function translate(x: number, y: number, z = 0): M4 { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; }
export function scale(x: number, y: number, z = 1): M4 { const m = ident(); m[0] = x; m[5] = y; m[10] = z; return m; }
const rad = (d: number) => (d * Math.PI) / 180;
export function rotZ(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; }
export function rotX(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; }
export function rotY(deg: number): M4 { const m = ident(), c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; }
export function skew(ax: number, ay: number): M4 { const m = ident(); m[4] = Math.tan(rad(ax)); m[1] = Math.tan(rad(ay)); return m; }
/** The projection of the local Z=0 plane, in row-major order. */
export function plane(m:M4){return [m[0],m[4],m[12],m[1],m[5],m[13],m[3],m[7],m[15]];}
export function inv3(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) throw new Error("singular transform");
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
export function mul3(a: number[], b: number[]): number[] {
  const o = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return o;
}


export function point4(m:M4,x:number,y:number,z=0,w=1):[number,number,number,number]{
  return [m[0]*x+m[4]*y+m[8]*z+m[12]*w,m[1]*x+m[5]*y+m[9]*z+m[13]*w,
    m[2]*x+m[6]*y+m[10]*z+m[14]*w,m[3]*x+m[7]*y+m[11]*z+m[15]*w];
}
// W is optical Z, affine over a local box. Its extrema are at corners.
export function nearestZ(m:M4,[x,y,w,h]:number[],depth=0){
  return m[15]+m[3]*x+m[7]*y+Math.min(0,m[3]*w)+Math.min(0,m[7]*h)+Math.min(0,m[11]*depth);
}
export function project(m:M4,x:number,y:number,z=0):[number,number]{
  const [u,v,,w]=point4(m,x,y,z);
  if(w<=0)throw Error("Projection behind the eye.");
  return [u/w,v/w];
}
export function projective(h:number[]):M4{
  return [h[0],h[3],0,h[6],h[1],h[4],0,h[7],0,0,1,0,h[2],h[5],0,h[8]];
}
export function inverse(m:M4):M4{
  const rows=Array.from({length:4},(_,r)=>Array.from({length:8},(_,c)=>c<4?m[c*4+r]:Number(c===4+r)));
  for(let c=0;c<4;c++){
    let k=c;
    for(let r=c+1;r<4;r++)if(Math.abs(rows[r][c])>Math.abs(rows[k][c]))k=r;
    if(Math.abs(rows[k][c])<1e-13)throw Error("singular transform");
    [rows[k],rows[c]]=[rows[c],rows[k]];
    const d=rows[c][c];
    for(let j=0;j<8;j++)rows[c][j]/=d;
    for(let r=0;r<4;r++)if(r!==c){
      const m=rows[r][c];
      for(let j=0;j<8;j++)rows[r][j]-=m*rows[c][j];
    }
  }
  return Array.from({length:16},(_,i)=>rows[i%4][4+Math.floor(i/4)]);
}
export function perspective(fx:number,fy:number,cx:number,cy:number):M4{
  return [fx,0,0,0,0,fy,0,0,cx,cy,1,1,0,0,0,0];
}
export const transpose=(a:M4)=>a.map((_,i)=>a[4*(i%4)+Math.floor(i/4)]);

