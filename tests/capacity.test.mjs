import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareCapacity,fifoStock,immediateStock,readDemand,runCapacity} from '../core/capacity.mjs';
import {createReservationState,reservationView} from '../core/reservation.mjs';
test('ties release first, input order breaks arrival ties, FIFO patience is inclusive',()=>{
 const p=compareCapacity('0,2,0\n0,2,2\n2,2,0',1,10);
 assert.deepEqual(p.direct.rows.map(r=>r.status),['return','no stock','return']);
 assert.deepEqual(p.fifo.rows.map(r=>r.status),['return','return','wait expired']);
 assert.equal(p.fifo.rows[1].wait,2);assert.equal(p.fifo.heldUnitMinutes,4);assert.equal(p.fifo.utilization,1);
});
test('hold deadline is exclusive and expired consumers do not block following shoppers',()=>{
 const p=compareCapacity('0,10,0\n1,1,3\n3,1,20',1,10);
 assert.equal(p.fifo.expiries,1);assert.equal(p.fifo.rows[1].decisionAt,4);
 assert.equal(p.fifo.rows[2].start,10);assert.equal(p.delta.accepted,1);
});
test('multiple units never overlap, unsorted traces retain stable IDs',()=>{
 const p=compareCapacity('5,3,0\n0,7,0\n2,10,0',2,15);
 assert.deepEqual(p.fifo.rows.map(r=>r.id),[2,3,1]);
 for(const u of [1,2]) {let last=0;for(const r of p.fifo.rows.filter(r=>r.unit===u)){assert.ok(r.start>=last);last=r.end;}}
 assert.equal(p.fifo.accepted,2);assert.equal(p.sensitivity.length,3);
});
test('pasted demand reports physical lines while request IDs count only requests',()=>{
 const prefix='\r\n  \r\n0,2,0\r\n';
 for(const [row,problem] of [['1,,0','expected'],['100801,1,0','Arrival'],['1,0,0','Visit delay'],['1,2,10081','Patience']]){
   assert.throws(()=>readDemand(prefix+row),new RegExp('^Error: Line 4: '+problem));
 }
 assert.throws(()=>readDemand('0,2,0\n\n1,1,3'),/Line 2: expected/);
 assert.throws(()=>readDemand(' 0,1,10081'),/Line 1: Patience/);
 assert.deepEqual(readDemand(prefix+'1,1,3\r\n'),readDemand('0,2,0\n1,1,3'));
 assert.equal(readDemand('\n\n'+Array(200).fill('0,1,1').join('\n')+'\n').at(-1).id,200);
});
test('bounded parse, reject ambiguous/corrupt inputs and stale forecast conditions',()=>{
 for(const t of ['', '0,,2','1,-1,0','1,1,0.5','1,0,1','0,1,2,3',Array(201).fill('0,1,1').join('\n')]) assert.throws(()=>readDemand(t));
 assert.throws(()=>runCapacity('0,1,0',0,1,true));assert.throws(()=>runCapacity('0,1,0',1,2,'true'));
 assert.deepEqual(reservationView(createReservationState(),8640000000000000).history.advanceHours,[]);
});
test('sensitivity bounded; per-request accounting and exact utilization reconcile across varied demand',()=>{
 for(let units=1;units<=5;units++) for(const win of [1,23,1440,10080]){
   const p=compareCapacity(Array.from({length:31},(_,i)=>[i%7,1+i%4,i%8].join(',')).join('\n'),units,win);
   for(const r of [p.fifo,p.direct]) {
    assert.equal(r.returns+r.expiries,r.accepted);assert.equal(r.accepted+r.timedOut+r.turnedAway,r.rows.length);
    assert.ok(r.heldUnitMinutes<=r.availableUnitMinutes);
   }
 }
});

test('minimum immediate stock covers each arrival, including releases at the deadline',()=>{
 const trace='6,15,0\n0,6,0\n1,6,0\n2,4,0';
 const units=immediateStock(compareCapacity(trace,1,10));
 assert.equal(units,3);
 assert.equal(runCapacity(trace,units,10,false).turnedAway,0);
 assert.equal(runCapacity(trace,units-1,10,false).turnedAway,1);
 assert.equal(immediateStock(compareCapacity('10,4,0\n0,15,0',2,10)),1);
});

test('FIFO minimum respects each wait limit even when immediate stock exceeds 20',()=>{
 // Each unit can serve 1 + floor(patience / 4) simultaneous arrivals.
 for (const patience of [0,3,4,7,8,80]) {
   const trace=Array(21).fill('0,4,'+patience).join('\n');
   const units=Math.ceil(21/(1+Math.floor(patience/4)));
   const plan=fifoStock(compareCapacity(trace,6,30));
   assert.deepEqual(plan,units>20 ? null : {units,longestWait:4*Math.floor(20/units)});
 }
 // The first hold expires at minute 4. A later, less patient arrival still needs its own unit.
 assert.deepEqual(fifoStock(compareCapacity('1,2,0\n0,8,0\n0,8,4',1,4)),{units:3,longestWait:0});
 assert.deepEqual(fifoStock(compareCapacity('0,8,0\n0,8,4',1,4)),{units:1,longestWait:4});
});
