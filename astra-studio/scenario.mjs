// Sheet-owned evidence. Only fixed formulas can be written, never assistant text.
export const marker='AURA | Scenario inputs';
export const inputs=[[marker,'Value','Basis','Source URL'],['Business price'],['Competitor 1 price'],['Competitor 2 price'],['Conversion rate'],['Target rate'],['Sessions',1000]];
export function scenario(){
 const grid=[['Scenario','List price','Sessions','Conversion','Orders','Units','Est. revenue','vs. base']];
 for(const [i,p] of [25,26,27,25].entries()){
  const r=i+16;
  grid.push([i===3?'Proposed target':'=A'+p,'=B'+p,'=$B$30',i===3?'=$B$29':'=$B$28','=ROUND(C'+r+'*D'+r+',0)','=E'+r,'=ROUND(B'+r+'*F'+r+',2)','=G'+r+'-$G$16']);
 }
 return grid;
}
export function inspect(rows,rendered){
 const actuals=rows.slice(4,12).filter(r=>typeof r?.[4]==='number').length;
 const state={actuals};
 if(rows[23]?.[0]!==marker)return state;
 const b=rows.slice(24,30).map(r=>r?.[1]);
 if(b.length!==6||!b.every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0)||b[3]>1||b[4]>1||!Number.isSafeInteger(b[5])||b[5]>1e9||!rows.slice(24,29).every(r=>/^https:\/\/[^\s]+$/.test(r[3])&&typeof r[0]==='string'&&r[0].length>0))return state;
 const area=rows.slice(14,19);
 if(!area.some(r=>r.some(v=>v!==''&&v!=null)))return {...state,ready:true,inputs:b,labels:rows.slice(24,27).map(r=>r[0])};
 const exact=scenario().every((row,i)=>row.every((v,j)=>v===area[i]?.[j]));
 const ok=exact&&[0,1,2,0].every((p,i)=>{
  const row=rendered?.[15+i],orders=Math.round(b[5]*b[i===3?4:3]);
  return row?.[4]===orders&&row[5]===orders&&typeof row[6]==='number'&&Math.abs(row[6]-orders*b[p])<0.006;
 });
 return {...state,verified:ok};
}
