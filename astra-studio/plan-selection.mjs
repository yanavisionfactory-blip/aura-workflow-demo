// The model selects a short operation code. Never accept an invented connector ID.
export function planChoices(available){
 const lookup=new Map(),choices=available.map(({op,...description},i)=>{
  const code='A'+(i+1);lookup.set(code,op);lookup.set(op,op);
  return {...description,op:code};
 });
 return {choices,resolve(steps){
  if(!Array.isArray(steps)||!steps.length||steps.length>8||steps.some(x=>!x||typeof x.op!=='string'||!lookup.has(x.op)))return null;
  return steps.map(x=>({...x,op:lookup.get(x.op)}));
 }};
}
