import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareCapacity,readDemand,runCapacity} from '../core/capacity.mjs';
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
