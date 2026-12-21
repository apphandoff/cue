import {Desk,output} from "./session.js";
import path from "node:path";
import {editorial} from "./editorial.js";
import {montage} from "./montage.js";
import {stylized,night} from "./stylized.js";
import {studio} from "./studio.js";

const desk=new Desk();
await desk.open();
try{
  const films={studio,editorial,montage,stylized};
  for(const entry of process.argv.length>2?process.argv.slice(2):Object.keys(films)){
    const film=films[entry as keyof typeof films](desk);
    await film.build();
    const master=await film.export();
    const stem=path.join(output,"v0.3-"+film.name.replace(/-[a-z]+$/,""));
    const source={video_path:master.path,tile_width:film.w>film.h?358:248};
    await film.request("render_filmstrip",{...source,count:12,output_path:stem+"-filmstrip.png"});
    await film.request("render_cut_joins",{...source,output_path:stem+"-cut-joins.png"});
    if(entry==="stylized")await desk.compareTheme(film.project,"thought",1200,night,stem+"-theme-ab.png");
  }
}finally{await desk.close();}
