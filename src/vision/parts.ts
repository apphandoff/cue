// One vocabulary for graph validation, provider selection and worker landmarks.
const pose = "nose left_eye_inner left_eye left_eye_outer right_eye_inner right_eye right_eye_outer left_ear right_ear mouth_left mouth_right left_shoulder right_shoulder left_elbow right_elbow left_wrist right_wrist left_pinky right_pinky left_index right_index left_thumb right_thumb left_hip right_hip left_knee right_knee left_ankle right_ankle left_heel right_heel left_foot_index right_foot_index".split(" ");
type Landmark = {model:"pose"|"face"|"hand"; ids:number[]};
const parts=new Map<string,Landmark>();
function add(name:string,model:Landmark["model"],...ids:number[]){
  parts.set(name,{model,ids});
}
pose.forEach((name,i)=>{add(name,"pose",i);add("pose."+i,"pose",i)});
for(let i=0;i<478;i++)add("face."+i,"face",i);
for(const name of ["head","face"])add(name,"face",33,263);
for(const name of ["chest","person"])add(name,"pose",12,11);
add("waist","pose",24,23);
for(const side of ["left","right"]){
  add(side+"_wrist","hand",0);
  add(side+"_index","hand",8);
  add(side+"_hand","hand",0,5,9,13,17); // Palm center
  for(let i=0;i<=20;i++)add(side+"_hand."+i,"hand",i);
}

export const partHint="Choose point, plane, face, head, person, chest, waist, left_hand, right_hand, "+
  "a pose name ("+pose.join(", ")+"), face.0-477, pose.0-32 or left_hand.0-20 / right_hand.0-20.";
export function landmark(name:string,mirrored=false){
  const point=parts.get(name);
  if(!point||!mirrored||point.model!=="pose")return point;
  const ids=point.ids.map(i=>pose.indexOf(pose[i].replace(/left|right/,side=>side==="left"?"right":"left")));
  return {...point,ids};
}
