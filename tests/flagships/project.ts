import {Desk} from "./session.js";
import {editorial} from "./editorial.js";
import {montage} from "./montage.js";
import {stylized} from "./stylized.js";
import {studio} from "./studio.js";

const desk=new Desk();
await desk.open();
try{
  const films={studio,editorial,montage,stylized};
  for(const entry of process.argv.length>2?process.argv.slice(2):Object.keys(films)){
    const film=films[entry as keyof typeof films](desk);
    await film.build();
    await film.export();
  }
}finally{await desk.close();}
