"""Offline texture bake. All fibers are drawn in periodic coordinates."""
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
out = Path('library/materials')
out.mkdir(exist_ok=True)
n=2048
rng=np.random.default_rng(77)
def save(name,pixels):
    Image.fromarray(np.clip(pixels,0,255).astype('uint8')).save(out/(name+'.png'))
def noise(scale):
    z=rng.normal(0,1,(n//scale,n//scale)).astype('f')
    return np.asarray(Image.fromarray(np.pad(z,2,mode='wrap')).resize((n+4*scale,n+4*scale),Image.Resampling.BICUBIC))[2*scale:-2*scale,2*scale:-2*scale]
fib=Image.new('L',(n,n),128)
pen=ImageDraw.Draw(fib)
for i in range(190000):
    x,y=rng.uniform(0,n,2)
    a=rng.uniform(0,6.283)
    r=min(60,rng.lognormal(2.1,.68))
    dx,dy=r*np.cos(a),r*np.sin(a)
    l=int(rng.uniform(40,217))
    for u in ([0,n] if x<60 else [0,-n] if x>n-60 else [0]):
        for v in ([0,n] if y<60 else [0,-n] if y>n-60 else [0]):
            pen.line([(x+u,y+v),(x+u+dx*.5-dy*.04,y+v+dy*.5+dx*.04),(x+u+dx,y+v+dy)],l)
grain=sum(noise(s)*a for s,a in [(1,6),(2,4),(4,3),(16,2),(64,2),(256,3)])+(np.asarray(fib,dtype='f')-128)*.27
save('paper-kraft-grain',np.array([198,163,119])+grain[:,:,None]*[1,.96,.9])
y,x=np.ogrid[:n,:n]
for name,slope in [('horizontal',0),('diagonal',.41)]:
    edge=n/2+(x-n/2)*slope
    for step in [512,256,128,64,32,16,8,4,2,1]:
        edge=edge+np.interp(x,np.arange(0,n+1,step),rng.normal(0,step**.64,n//step+1))
    d=edge-y+grain*.21+(np.asarray(fib,dtype='f')-128)*.072
    save('torn-edge-'+name,np.dstack([np.clip(238+grain,0,255)]*3+[np.clip(128+d*90,0,255)]))
x=x/n-.5
y=y/n-.5
def light(name,colour,alpha):
    save(name,np.dstack([np.broadcast_to(c,(n,n)) for c in colour]+[alpha*255]))
a=np.exp(-((x+.51+noise(128)*.012)/.14)**2-((y-.16)/.51)**2)
light('film-burn-warm',[255,60+161*a,25+105*a],a*.94)
b=np.exp(-((x-.47)/.22)**2-((y+.12)/.36)**2)
light('light-leak-amber',[255,147+42*b,61],.65*b+.22*np.exp(-((y+.17)/.006)**2-(x-.28)**2*4))
dots=np.cos(2*np.pi*(161*x+62*y))+np.cos(2*np.pi*(161*y-62*x))
light('halftone-screen',[28,23,20],np.clip((dots-.64)*3+.5,0,1))
light('crt-glass-overlay',[206,227,255],.046*(1+np.cos(2*np.pi*x*512))+.19*np.exp(-((x+.46+.33*y*y)/.054)**2-((y+.25)/.42)**2)+.1*np.exp(-((y+.48+.25*x*x)/.048)**2))
