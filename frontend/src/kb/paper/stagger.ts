export const ease='cubic-bezier(.2,.8,.2,1)';
export function stagger(box:HTMLElement, selector:string,y:number,step:number,max:number,blur:number){
  [...box.querySelectorAll(selector)].slice(0,max).forEach((el,i)=>el.animate?.([
    {opacity:0, transform:`translateY(${y}px)`,filter:`blur(${blur}px)`},
    {opacity:1,transform:'none',filter:'blur(0)'}],{duration:380,delay:i*step*1000,easing:ease,fill:'backwards'}));
}
