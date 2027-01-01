import {address,getNode,pathOf} from "./direct.js";
import {decimal,value} from "./clock.js";
import {fail} from "./errors.js";
import {visible,type NodeOf} from "./graph.js";
import type {Numeric} from "./kinematics/curve.js";
import {parseExpression,evaluate,type Program} from "./expression.js";
import {tracked} from "./geometry.js";
import {distribution} from "./distribution.js";
import {animatable,type Session,type Evaluation} from "./evaluation.js";

type Relation=NodeOf<"property_relationship">;
type Slot={key:string;ref:string;rank:number;count:number};
type Binding={relation:Relation;slot:Slot;component?:number};
export function splitComponent(path:string){
  const suffix=/\.(?:position|offset|scale|anchor|xy|trim|pos|direction)\.([xyz])$/.exec(path)?.[1];
  return {path:suffix?path.slice(0,-2):path,component:suffix?"xyz".indexOf(suffix):undefined};
}
// Whole-vector replacements own every axis. Separate component writers can coexist.
export function overlaps(a:string,b:string){
  const x=splitComponent(a),y=splitComponent(b);
  return x.path===y.path&&(x.component==null||y.component==null||x.component===y.component);
}
export class Relationships{
  readonly programs=new Map<string,Program>();
  readonly bindings=new Map<string,Binding[]>();
  readonly targets=new Map<string,Set<string>>();
  private slots=new Map<string,Map<string,Slot>>();
  constructor(readonly s:Session){
    const graph=new Map<string,Set<string>>();
    function edge(from:string,to:string){
      if(!graph.has(from))graph.set(from,new Set());
      graph.get(from)!.add(to);
    }
    for(const n of s.list)if(n.type==="collection")
      this.slots.set(n.id,new Map(n.slots.map((x,rank)=>[x.key,{...x,rank,count:n.slots.length}])));
    for(const n of s.list)if(n.type==="field"||n.type==="property_relationship"){
      const program=parseExpression(n.expression,n.id);
      this.programs.set(n.id,program);
      for(const path of program.reads){
        const a=address(s.p,splitComponent(path).path),source=getNode(s.p,a.owner);
        if(source.type==="field"&&!a.field)edge(n.id,source.id);
        else if(source.type==="track"&&a.field==="xy")edge(n.id,source.clip+".position");
        else{
          if(!animatable(source,!!a.part).includes(a.field))
            fail("expression_path","Read a numeric property, field or positional track.",{node:n.id,address:path});
          edge(n.id,pathOf(a));
        }
      }
      if(n.type==="field"){
        if(!this.slots.has(n.items))fail("collection_required","A field needs a collection.",{node:n.id});
        if(/\bp\b/.test(n.expression))for(const {ref} of this.slots.get(n.items)!.values()){
          const layout=s.distributions.get(ref);
          if(layout)for(const key of animatable(getNode(s.p,layout.id)))edge(n.id,layout.id+"."+key);
        }
        continue;
      }
      const target=splitComponent(n.target),a=address(s.p,target.path);
      const slots=this.slots.get(a.owner)?.values()??[{key:a.owner,ref:a.owner,rank:0,count:1}];
      for(const slot of slots){
        const source=getNode(s.p,slot.ref),key=a.part?"@"+a.part.id:slot.ref;
        if(!animatable(source,!!a.part).includes(a.field)||(a.field==="gain"&&source.type!=="depth_blur"||["pan","stroke","fill","tint","color","shadow.color"].includes(a.field)))
          fail("driver_target","Choose a numeric picture or layout property.",{node:n.id,address:n.target});
        if(a.field.includes(".")&&!Object.hasOwn(a.part?.style??source,a.field.split(".")[0]))
          fail("driver_target","Author the effect or attachment before driving it.",{node:n.id,address:n.target});
        const id=key+"."+a.field,actual=pathOf({...a,owner:slot.ref});
        const lane=actual+n.target.slice(target.path.length);
        const stack=this.bindings.get(id)??[];
        if((n.mode??"replace")==="replace"&&(
          stack.some(x=>(x.relation.mode??"replace")==="replace"&&(x.component==null||target.component==null||x.component===target.component))||
          s.writers.get(key)?.some(w=>(w.mode??"replace")==="replace"&&overlaps(w.target,lane))))
          fail("multiple_writers","Use at most one replacement per property.",{address:n.target});
        stack.push({slot,component:target.component,relation:n});
        this.bindings.set(id,stack);
        if(!this.targets.has(key))this.targets.set(key,new Set());
        this.targets.get(key)!.add(a.field);
        edge(actual,n.id);
      }
    }
    const done=new Set<string>(),active:string[]=[];
    function visit(path:string){
      if(done.has(path))return;
      const start=active.indexOf(path);
      if(start>=0){
        const cycle=active.slice(start).concat(path);
        fail("dependency_cycle","Circular expression "+cycle.join(" -> "),{address:path,observed:cycle});
      }
      if(active.length>=128)fail("expression_limit","Dependency depth exceeds 128.",{address:path});
      active.push(path);
      for(const next of graph.get(path)??[])visit(next);
      active.pop();done.add(path);
    }
    for(const key of graph.keys())visit(key);
  }
  field(e:Evaluation,id:string){
    const n=getNode(e.p,id);
    if(n.type!=="field")fail("field_required","Choose a field.",{node:id});
    return Object.fromEntries([...this.slots.get(n.items)!].map(([key,slot])=>[key,this.run(e,n.id,slot)]));
  }
  run(e:Evaluation,id:string,slot:Slot):Numeric {
    return e.memo("expr/"+id+"/"+slot.key,()=>{
      const s=this.s,t=value(e.t),member=getNode(e.p,slot.ref);
      const position=()=>{
        if(!visible(member))fail("picture_required","Position needs a visual member.",{node:id});
        const p=s.base(member,"position") as number[],d=distribution(e,member)?.position;
        return d?[p[0]+d[0],p[1]+d[1]]:p;
      };
      const read=(path:string,time?:number,velocity=false):Numeric=>{
        const {path:base,component}=splitComponent(path),a=address(s.p,base),n=getNode(s.p,a.owner);
        const sample=(at?:number):Numeric=>{
          if(at!=null&&(at<value(e.format.range[0])||at>value(e.format.range[1])))
            fail("outside_project","Property sample lies outside the project.",{node:id,project:at});
          const frame=at==null||at===t?e:e.sample(decimal(String(at)));
          let x:Numeric;
          if(n.type==="field"){
            const other=this.slots.get(n.items)!.get(slot.key);
            if(!other)fail("slot_missing","No matching field slot.",{node:id,observed:slot.key});
            x=this.run(frame,n.id,other);
          }else if(n.type==="track"){
            const clip=getNode(frame.p,n.clip);
            if(visible(member)&&visible(clip)&&(member.parent!==clip.parent||member.camera||member.at_depth))
              fail("basis_mismatch","Track and member must share a canvas.",{node:id,observed:slot.key});
            x=tracked(frame,n.id).xy;
          }else x=frame.property(n,a.field,a.part);
          if(component===undefined)return x;
          if(typeof x==="number"||x[component]===undefined)fail("value_shape","Missing property component.",{node:id,address:path});
          return x[component];
        }
        if(!velocity)return sample(time);
        const step=1e-5,lo=Math.max(value(e.format.range[0]),time!-step),hi=Math.min(value(e.format.range[1])-1e-9,time!+step);
        if(hi<=lo)fail("outside_project","Velocity time is outside the project.",{node:id,project:time});
        const x=sample(lo),y=sample(hi);
        return typeof x==="number"?((y as number)-x)/(hi-lo):x.map((v,i)=>((y as number[])[i]-v)/(hi-lo));
      };
      return evaluate(this.programs.get(id)!,{node:id,seed:e.format.seed,key:slot.key,i:slot.rank,n:slot.count,t,position,read});
    });
  }
}
