import {useEffect,useRef,useState,type ReactNode} from "react";
// Keep dialog owners mounted after their launch menu closes.
export function Flyout({label,children}:{label:string;children:ReactNode}){
  const [open,set]=useState(false);
  const node=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!open)return;
    const outside=(e:Event)=>{if(!node.current?.contains(e.target as Node))set(false)};
    document.addEventListener("pointerdown",outside,true);
    document.addEventListener("focusin",outside,true);
    return ()=>{document.removeEventListener("pointerdown",outside,true);document.removeEventListener("focusin",outside,true)};
  },[open]);
  return <div ref={node} className="atelier-fly" onKeyDown={e=>{
    if(open&&e.key==="Escape"){e.stopPropagation();set(false);trigger.current?.focus()}
  }}>
    <button aria-label={label} ref={trigger} type="button" aria-expanded={open} onClick={()=>set(!open)}>{label} ﹀</button>
    <div hidden={!open} className="atelier-actions" onClick={e=>{
      const target=(e.target as Element).closest("button");
      if(target&&e.currentTarget.contains(target)){set(false);trigger.current?.focus()}
    }}>{children}</div>
  </div>
}
