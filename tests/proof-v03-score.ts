// Original sound recordings for the films. All picture timing, sound
// placement, edits, ducking, transitions and mastering live in the Cue edit.
import fs from "node:fs";
import path from "node:path";
export type Score="rush"|"ink"|"post";
const rate=48000,pi=Math.PI*2;
const tone=(n:number)=>440*2**((n-69)/12);
const env=(x:number)=>Math.max(0,Math.min(1,x));
const books={
  rush:[[38,53,57,60,64],[33,55,57,60,64],[34,53,57,60,62],[36,55,58,62,64]],
  ink:[[36,52,55,59,62],[33,52,55,60,62],[29,52,55,57,60],[31,50,53,57,59]],
  post:[[35,54,57,61,62],[31,50,54,57,59],[38,54,57,61,64],[33,52,56,59,61]],
};
export function record(file:string,score:Score,ms:number){
  const dance=score==="rush",noir=score==="post";
  const N=Math.round(rate*ms/1000);
  const l=new Float32Array(N),r=new Float32Array(N),room=new Float32Array(N);
  let seed=129519;
  function rand(){seed=Math.imul(48271,seed)+1|0;return seed/2147483648;}
  const beat=60/(dance?120:noir?96:90);
  function play(pos:number,seconds:number,gain:number,pan:number,send:number,sample:(t:number)=>number){
    const offset=Math.round(pos*beat*rate),end=Math.min(N-offset,Math.round(seconds*rate));
    const a=Math.sqrt(1-pan),b=Math.sqrt(1+pan);
    for(let i=0;i<end;i++){
      const x=sample(i/rate)*gain*Math.min(1,i/48,(end-i)/240);
      const j=i+offset;
      l[j]+=x*a;r[j]+=x*b;room[j]+=x*send;
    }
  }
  function kick(pos:number,level:number){
    play(pos,.46,level,0,.045,t=>{
      const f=pi*(t*(dance?49:54)+1.64*(1-Math.exp(-65*t))+.49*(1-Math.exp(-240*t)));
      return Math.tanh(Math.sin(f)*1.5)*Math.exp(-9*t)+.28*rand()*Math.exp(-400*t);
    });
  }
  function snare(pos:number,level:number){
    let dust=0;
    play(pos,.29,level,-.07,.43,t=>{
      const n=rand();dust+=.43*(n-dust);
      return (.5*Math.sin(pi*(178*t+.36*(1-Math.exp(-160*t))))+.2*Math.sin(pi*307*t))*Math.exp(-34*t)
        +(n-.52*dust)*Math.exp(-22*t)*(.82+.36*Math.cos(pi*73*t));
    });
  }
  function hat(pos:number,level:number,tail:number,pan:number){
    let last=0;
    play(pos,tail*5,level,pan,.17,t=>{
      const n=rand(),h=n-last;last=n;
      return (h*.65+.22*Math.sin(pi*6021*t)*Math.sin(pi*4238*t))*Math.exp(-t/tail);
    });
  }
  function bass(pos:number,n:number,length:number,level:number){
    const f=tone(n);
    play(pos,length*beat,level,0,.023,t=>{
      const p=pi*(f*t+.035*(1-Math.exp(-80*t)));
      return env(t*95)*env((length*beat-t)*22)*Math.exp(-(dance?2.5:1.45)*t)*
        Math.tanh(1.22*Math.sin(p)+.42*Math.sin(2*p)+.42*Math.sin(3*p)*Math.exp(-13*t));
    });
  }
  function keys(pos:number,n:number,len:number,level:number,pan:number,bell=false){
    const f=tone(n),p0=rand()*.03;
    play(pos,len*beat,level,pan,bell?.61:.38,t=>{
      const p=pi*f*t+p0,v=.0024*Math.sin(t*32);
      const strike=Math.exp(-(bell?4:8)*t);
      const m=Math.sin(p*(bell?2.996:2.008))*strike*(noir?1.02:.66);
      return env(t*(bell?280:100))*env((len*beat-t)*8)*Math.exp(-t*(bell?2.55:1.7))*(
        Math.sin(p+m+v)+.48*Math.sin(1.0028*p-.8*m)+.17*Math.sin(2*p+.6)*strike+
        (noir?.09:.028)*rand()*Math.exp(-t*80));
    });
  }
  function strings(pos:number,n:number,len:number,level:number,pan:number){
    const f=tone(n);
    play(pos,len*beat,level,pan,.65,t=>{
      const p=pi*f*t+.075*Math.sin(pi*t*4.2);
      const swell=Math.sin(Math.PI*t/(len*beat));
      return swell*(Math.sin(p)+.57*Math.sin(p*1.005)+.18*Math.sin(p*2)+.12*Math.sin(p*3.007));
    });
  }
  function stab(pos:number,n:number,bend:number,level:number){
    const f=tone(n);
    play(pos,.34,level,.14,.37,t=>{
      const p=pi*(f*t+bend*(1-Math.exp(-58*t)));
      const bright=Math.exp(-19*t);
      return Math.exp(-9*t)*Math.tanh(Math.sin(p)+.69*Math.sin(1.006*p)+bright*(
        .84*Math.sin(2*p)+.57*Math.sin(3*p)+.4*Math.sin(4.01*p)+.32*Math.sin(6*p)+.23*Math.sin(8*p)));
    });
  }
  const bars=Math.ceil(ms/(beat*4000));
  for(let bar=0;bar<bars;bar++){
    const t=4*bar;
    const final=bar===bars-1&&bars>5;
    const space=dance?bar===3||bar===9:noir?bar===5||bar===11:bar%8===3;
    const chord=books[score][final?0:bar%4];
    const root=chord[0];
    const intro=bar===0&&!dance;
    const push=bar%4===3;
    if(noir){
      strings(t,root+12,4.4,.093,-.26);
      strings(t+.44,chord[2],3.92,.064,.36);
      if(bar>2)strings(t+.27,chord[4]+12,3.62,.043,-.5);
    }
    if(dance){
      if(!space&&!final){
        for(const at of (bar%2?[.25,1.75,2.25,3,3.75]:[0,1.75,2.75])){
          stab(t+at,(at<2?chord[1]:chord[3])+(push?12:0),at===0?1.3:-.45,.15);
          stab(t+at+.003,chord[2],.64,.116);
        }
        if(bar>3)for(let i=0;i<8;i++){
          const at=t+i*.50;
          play(at+.21,.128,.078,-.24,.12,s=>Math.exp(-s*26)*Math.sin(pi*(241*s+.35*(1-Math.exp(-42*s)))));
        }
      }else strings(t,chord[4],4,.084,.14);
      for(const at of (final?[0]:space?[0,1.5]:push?[0,.75,1.75,2.5,3.25,3.75]:[0,1,2,3]))kick(t+at,.49);
      for(const at of (final?[]:space?[1]:[1,3]))snare(t+at+.009,.278);
      if(push&&!final&&!space)snare(t+3.768,.153);
      for(const at of (final?[0]:space?[0,.75,1.5]:[0,.75,1.5,2,2.75,3.5,3.75]))
        bass(t+at,root+(at===1.5?12:at===3.75?7:0),final?2:at===3.5?.21:.44,at===0?.28:.364);
    }else{
      bass(t,root,final?2.8:1.85,.295);
      if(!space&&!final){
        bass(t+2.45,root+7,.85,.207);
        if(push)bass(t+3.48,root+12,.41,.17);
      }
      if(!intro&&!space&&!final){
        for(const at of (noir?[0,1.73,2.5]:[0,2.48]))kick(t+at,noir?.29:.17);
        for(const at of [1,3])snare(t+at+.021,noir?.16:.076);
        if(push)snare(t+3.58,.056);
      }
    }
    if(!final&&!intro)for(let i=0;i<(space?6:16);i++){
      if(i%2!==0&&(!dance||rand()>.08))continue;
      const loose=rand()*.006;
      hat(t+i*.25+(i%2?.024:.007)+loose,((i%4===2)?.089:.042)*(dance?1:.47),
        i%4===2?(push?.072:.038):.016,(i%4===2?1:-1)*(.2+rand()*.18));
    }
    for(const at of (final?[0]:dance?(space?[0,1.5]:[.50,1.25,2.5,3.25]):space?[0]:[0,2.75])){
      for(let k=1;k<5;k++)keys(t+at+k*(dance?.006:.018),chord[k],final?3.8:dance?.58:1.89,
        (dance?.05:.062)*(at>=2?.75:1),-.56+.24*k);
    }
    const tune=dance?[4,2,3,1,2]:noir?[3,2,1,3,4]:[4,3,1,2,3];
    const notes=dance?[0,.74,1.75,2.48,3.49]:noir?[.5,1,1.51,2.53,3.52]:[.51,1.61,1.94,2.55,3.42];
    if(!final&&(!dance||bar%4===2))notes.forEach((at,i)=>{
      if((space&&i>1)||(!dance&&!noir&&(bar%2===1||i===2))||(dance&&bar%2===0&&i===4))return;
      const n=chord[tune[i]]+(i===1&&bar%2?0:12);
      keys(t+at,n,1.8,(dance?.065:noir?.048:.033)*(i%2?.69:1),i%2?.27:-.24,true);
    });
    else if(final)keys(t+.047,chord[2]+12,3,.07,.16,true);
  }
  // Asymmetric early reflections and a dotted-eighth tape return.
  for(const [delay,pan,feedback] of [[.033,.8,.61],[.043,-.68,.57],[.079,.35,.42],[beat*.75,-.35,.36]]){
    const size=Math.round(rate*delay),ring=new Float32Array(size);
    let roll=0;
    for(let i=0;i<N;i++){
      const j=i%size;
      roll+=.34*(ring[j]-roll);
      ring[j]=room[i]+roll*feedback;
      l[i]+=roll*.16*(1-pan);r[i]+=roll*.16*(1+pan);
    }
  }
  const out=Buffer.alloc(44+4*N);
  out.write("RIFF");out.writeUInt32LE(out.length-8,4);out.write("WAVEfmt ",8);
  out.writeUInt32LE(16,16);out.writeUInt16LE(1,20);out.writeUInt16LE(2,22);
  out.writeUInt32LE(rate,24);out.writeUInt32LE(rate*4,28);out.writeUInt16LE(4,32);
  out.writeUInt16LE(16,34);out.write("data",36);out.writeUInt32LE(N*4,40);
  for(let i=0;i<N;i++){
    const fade=env((N-i)/(rate*.28));
    out.writeInt16LE(28800*fade*Math.tanh(l[i]*1.23),44+4*i);
    out.writeInt16LE(28800*fade*Math.tanh(r[i]*1.23),46+4*i);
  }
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,out);
}
