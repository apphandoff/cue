import {project,type M4} from "./mat.js";

type Rect=[number,number,number,number]; // left, top, right, bottom
export function projected(m:M4,l:number,t:number,r:number,b:number):Rect {
  const q=[project(m,l,t),project(m,r,t),project(m,l,b),project(m,r,b)];
  return [Math.min(...q.map(p=>p[0])),Math.min(...q.map(p=>p[1])),
    Math.max(...q.map(p=>p[0])),Math.max(...q.map(p=>p[1]))];
}
