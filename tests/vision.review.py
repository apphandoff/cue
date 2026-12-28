"""Lossless native edge audit. Outputs evidence only, never authored media."""
from pathlib import Path
import json
import sys
import zlib
import cv2 as cv
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'src'/'vision'))
from common import Source


def image(linear):
    transfer = np.where(linear<.0031308,12.92*linear,1.055*np.maximum(0.,linear)**(1/2.4)-.055)
    return np.uint8(np.clip(transfer,0,1)*255+.5)


def review(root,case):
    out = root/'runs/H-vision'
    job = json.loads((out/f'{case}.request.json').read_text())
    result = json.loads((out/f'{case}.result.json').read_text())
    artifact = json.loads((out/'cache'/result['key']/'manifest.json').read_text())
    sample = next(s for s in artifact["samples"] if s["pts"]==job["ref"])
    s = Source(job)
    _,frame = next(s.walk(sample["displayID"],sample["displayID"]))
    w,h = s.size
    packet = out/'cache'/sample["planes"]["matte"]["path"]
    data = np.frombuffer(zlib.decompress(packet.read_bytes()),'<f2').reshape(h,w,4)
    a = data[:,:,3]
    cv.imwrite(str(out/f'{case}-alpha.png'),np.uint16(a.astype(np.float32)*65535))
    columns = []
    # Process one contribution at a time to bound memory at native 4K resolution.
    for key in ["original","foreground","background","light","dark","confidence"]:
        plane = np.empty((h,w,3),np.uint8)
        for y in range(0,h,96):
            region = data[y:y+96].astype(np.float32)
            alpha = region[:,:,3:]
            x,y0 = np.meshgrid(np.arange(w),np.arange(y,y+len(region)))
            color = s.linear_at(frame,x,y0)
            fg = alpha*color+region[:,:,:3]
            bg = (1.-alpha)*color-region[:,:,:3]
            if key=="original": rgb = color
            if key=="foreground": rgb = fg
            if key=="background": rgb = bg
            if key=="light": rgb = fg+(1.-alpha)*np.float32([.98,.76,.08])
            if key=="dark": rgb = fg+(1.-alpha)*np.float32([.002,.001,.013])
            if key=="confidence":
                payload = out/'cache'/sample['planes']['confidence']['path']
                values = np.frombuffer(zlib.decompress(payload.read_bytes()),np.uint8).reshape(h,w)[y:y+96]
                plane[y:y+96] = values[:,:,None]
                continue
            assert np.max(np.abs(fg+bg-color))<2e-6
            plane[y:y+96] = image(rgb)[:,:,::-1]
        cv.imwrite(str(out/f'{case}-{key}-{sample["pts"]}.png'),plane)
        columns.append(cv.resize(plane,(234,416),interpolation=cv.INTER_AREA))
    columns.insert(1,cv.cvtColor(cv.resize(np.uint8(a.astype(np.float32)*255),(234,416),interpolation=cv.INTER_AREA),cv.COLOR_GRAY2BGR))
    cv.imwrite(str(out/f'{case}-comparison.png'),np.hstack(columns))
    print(case,result["digest"],sample["pts"],s.size)

if __name__=="__main__":
    cv.setNumThreads(2)
    for case in sys.argv[2:]:
        review(Path(sys.argv[1]),case)
