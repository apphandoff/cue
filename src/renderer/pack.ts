// The executable stream consists of a dictionary of draw templates and
// columns of scalar uniforms. Each template is sent once per structural
// change (a cut, a pass entering or leaving, a differing shutter tap count).
// Texture sample names are dictionary references, never stringified frames.
type RecordTree=Record<string,unknown>;
type Column={path:(string|number)[];string:boolean};
type Block<T>={start:number;count:number;template:T;columns:Column[];offset:number};
type Header<T>={blocks:Block<T>[];dictionary:string[]};

function fields(value:object){return Object.keys(value).filter(k=>(value as RecordTree)[k]!==undefined);}
function lookup(root:unknown,path:Column["path"]){
  let o=root as RecordTree;
  for(let i=0;i<path.length-1;i++)o=o[path[i]] as RecordTree;
  return o;
}
function inspect(a:unknown,b:unknown,path:Column["path"],columns:Column[]):boolean{
  if(a===b)return true;
  if(typeof a!==typeof b||a==null||b==null)return false;
  if(typeof a==="number"||typeof a==="string"){
    columns.push({path,string:typeof a==="string"});
    return true;
  }
  if(typeof a!=="object"||typeof b!=="object"||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=fields(a);
  if(keys.length!==fields(b).length)return false;
  for(const k of keys){
    const left=(a as RecordTree)[k],right=(b as RecordTree)[k];
    if(left===right)continue;
    if(!inspect(left,right,[...path,k],columns))return false;
  }
  return true;
}

export function pack<T>(samples:T[]):Uint8Array {
  const dictionary=new Map<string,number>(),blocks:Block<T>[]=[],values:number[]=[];
  function symbol(name:string){
    let key=dictionary.get(name);
    if(key===undefined){key=dictionary.size;dictionary.set(name,key);}
    return key;
  }
  for(let start=0;start<samples.length;){
    const template=samples[start],changed=new Map<string,Column>();
    let end=start+1;
    for(;end<samples.length;end++){
      const diff:Column[]=[];
      if(!inspect(template,samples[end],[],diff))break;
      for(const c of diff)changed.set(c.path.join("\u0000"),c);
    }
    const columns=[...changed.values()];
    blocks.push({template,start,count:end-start,columns,offset:values.length});
    for(let i=start;i<end;i++)for(const c of columns){
      const v=lookup(samples[i],c.path)[c.path.at(-1)!];
      values.push(c.string?symbol(v as string):v as number);
    }
    start=end;
  }
  const meta=new TextEncoder().encode(JSON.stringify({blocks,dictionary:[...dictionary.keys()]}));
  const offset=Math.ceil((meta.length+8)/8)*8;
  const buffer=new ArrayBuffer(offset+8*values.length);
  new Uint32Array(buffer,0,2).set([meta.length,offset]);
  new Uint8Array(buffer,8,meta.length).set(meta);
  new Float64Array(buffer,offset).set(values);
  return new Uint8Array(buffer);
}

export function unpack<T>(bytes:Uint8Array){
  const data=bytes.byteOffset%8?bytes.slice():bytes;
  const [n,offset]=new Uint32Array(data.buffer,data.byteOffset,2);
  const {blocks,dictionary}:Header<T>=JSON.parse(new TextDecoder().decode(data.subarray(8,n+8)));
  const scalars=new Float64Array(data.buffer,data.byteOffset+offset,(data.byteLength-offset)/8);
  const frames:T[]=[];
  for(const block of blocks){
    let j=block.offset;
    for(let i=0;i<block.count;i++){
      const sample=structuredClone(block.template);
      for(const c of block.columns){
        const v=scalars[j++];
        lookup(sample,c.path)[c.path.at(-1)!]=c.string?dictionary[v]:v;
      }
      frames.push(sample);
    }
  }
  return frames;
}
