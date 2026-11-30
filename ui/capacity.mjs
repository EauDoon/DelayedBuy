import { compareCapacity } from '../core/capacity.mjs';

const presets = {
  rush:'0,120,0\n0,60,180\n15,600,30\n90,120,180\n120,40,60',
  staggered:'0,60,30\n120,60,30\n240,60,30\n360,60,30',
  expiry:'0,1500,0\n15,80,1800\n30,70,30\n60,90,1500'
};
function table(headers, rows) {
  // Cell values come only from the bounded model: numbers and fixed enum labels.
  return '<div class="res-table-wrap" tabindex="0" role="region" aria-label="'+headers[0]+' comparison"><table><thead><tr>'+headers.map(h=>'<th scope="col">'+h+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(r=>'<tr>'+r.map(v=>'<td>'+(v??'—')+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
}
export function mountCapacity(main) {
  main.innerHTML = '<div class="frame workspace"><a class="backlink" href="#reservation">← 24-hour rehearsal</a><div class="kicker">Offline / Planning lab</div><h1>Plan stock for a pause.</h1><p class="intro">What changes when shoppers may wait for a unit? Replay a fictional arrival trace under two allocation policies. No checkout, inventory change or sales forecast.</p>'+
  '<section class="panel"><h2>Design a rehearsal</h2><label>Demand preset <select id="cap-preset"><option value="rush">Morning rush</option><option value="staggered">Staggered visits</option><option value="expiry">Expiry pressure</option></select></label>'+
  '<p><label>Stock units <input id="cap-stock" type="number" min="1" max="20" value="1"></label> <label>Hold window (minutes) <input id="cap-window" type="number" min="1" max="10080" value="1440"></label></p>'+
  '<label for="cap-trace">One request per line: arrival, visit delay after allocation, maximum queue wait (all in minutes)</label><textarea id="cap-trace" rows="6" cols="32"></textarea>'+
  '<p><button class="btn orange" type="button" id="cap-run">Compare policies</button> <button class="btn outline" type="button" id="cap-download">Download study JSON</button></p><p role="status" id="cap-message"></p></section><div id="cap-results"></div></div>';
  const by=id=>main.querySelector('#cap-'+id);
  const trace=by('trace');trace.value=presets.rush;
  let packet;
  function draw() {
    try {
      packet=compareCapacity(trace.value,by('stock').valueAsNumber,by('window').valueAsNumber);
      by('download').disabled=false;
      by('message').textContent=packet.direct.rows.length+' simulated requests compared.';
      const stats=r=>[r.queue?'FIFO with patience':'Reject when full',r.accepted,r.returns,r.expiries,r.timedOut+r.turnedAway,r.meanAcceptedWait?.toFixed(1),r.utilization==null?null:(100*r.utilization).toFixed(1)+'%'];
      by('results').innerHTML='<section class="panel"><h2>Policy comparison</h2>'+table(['Policy','Allocated','Return visits','Expired holds','Unserved','Mean wait of allocated (min)','Stock utilization'],[stats(packet.direct),stats(packet.fifo)])+
      '<p>Utilization is occupied unit-minutes divided by stock × elapsed minutes from the first arrival to the last decision under that policy. Return visits are not purchases.</p></section>'+
      '<section class="panel"><h2>Hold-window sensitivity</h2>'+table(['FIFO window (min)','Allocated','Returns','Expired','Occupied unit-minutes'],packet.sensitivity.map(r=>[r.window,r.accepted,r.returns,r.expired,r.heldUnitMinutes]))+
      '</section><section class="panel"><h2>Request-by-request audit</h2>'+table(['Request','Arrival','No queue','FIFO outcome','FIFO wait','Unit','Allocated at','Decision at'],packet.fifo.rows.map((r,i)=>[r.id,r.arrival,packet.direct.rows[i].status,r.status,r.wait,r.unit,r.start,r.decisionAt]))+
      '<p>'+packet.rules+'</p></section>';
    } catch(e) {packet=null;by('download').disabled=true;by('results').replaceChildren();by('message').textContent=e.message;}
  }
  function dirty(){packet=null;by('download').disabled=true;by('results').replaceChildren();by('message').textContent='Inputs changed. Compare again to refresh the results.';}
  by('preset').onchange=()=>{trace.value=presets[by('preset').value];draw();};
  for(const c of [trace,by('stock'),by('window')]) c.oninput=dirty;
  by('run').onclick=draw;
  by('download').onclick=()=>{
    if(!packet)return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(packet,null,2)+'\n'],{type:'application/json'}));
    const a=document.createElement('a');a.href=url;a.download='delayedbuy-capacity-study.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  draw();
}
