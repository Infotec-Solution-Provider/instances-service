const assert=require('node:assert/strict');
const test=require('node:test');
const Pools=require('../dist/services/pools.service').default;
test('admin query can disable connection-loss replay while legacy three-argument reads still work',async()=>{
 const get=Pools.getOrCreatePool,remove=Pools.removePool;let calls=0;
 try{
  Pools.getOrCreatePool=async()=>({query:async()=>{calls++;const error=new Error('synthetic-connection-loss');error.code='PROTOCOL_CONNECTION_LOST';throw error;}});
  Pools.removePool=()=>{};
  await assert.rejects(Pools.query('fixture','SELECT 1',[],{retryOnConnectionLoss:false}),/synthetic-connection-loss/);assert.equal(calls,1);
  Pools.getOrCreatePool=async()=>({query:async()=>[{id:1}]});
  assert.deepEqual(await Pools.query('fixture','SELECT 1',[]),[{id:1}]);
 }finally{Pools.getOrCreatePool=get;Pools.removePool=remove;}
});
