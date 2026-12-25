'use strict';

const {before,after,test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {WebSocket}=require('ws');

let app,base,tempDir,fan,admin;
async function request(route,{method='GET',token,body}={}) {
  const response=await fetch(`${base}${route}`,{method,headers:{...(token?{authorization:`Bearer ${token}`}:{ }),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  let data={};try{data=await response.json();}catch{}return {status:response.status,data};
}
before(async()=>{
  tempDir=fs.mkdtempSync(path.join(os.tmpdir(),'krikbuzz-test-'));
  process.env.DATA_FILE=path.join(tempDir,'data.json');process.env.DATABASE_URL='';process.env.REDIS_URL='';process.env.JWT_SECRET='test-secret-only';process.env.ADMIN_EMAIL='admin@example.test';process.env.GEMINI_API_KEY='';
  app=require('../server');app.db.users=[];app.db.balls=[];app.db.predictions=[];app.db.chat=[];app.db.nextSeq=1;
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${app.server.address().port}`;
  const f=await request('/api/auth/signup',{method:'POST',body:{name:'Fan One',email:'fan@example.test',password:'fan-password-123'}});
  const a=await request('/api/auth/signup',{method:'POST',body:{name:'Admin One',email:'admin@example.test',password:'admin-password-123'}});
  fan=f.data;admin=a.data;
});
after(async()=>{if(app?.server.listening)await new Promise(resolve=>app.server.close(resolve));if(tempDir)fs.rmSync(tempDir,{recursive:true,force:true});});

test('health and static client endpoints respond',async()=>{
  assert.deepEqual((await request('/api/health')).data,{status:'ok'});
  const page=await fetch(`${base}/`);assert.equal(page.status,200);assert.match(await page.text(),/Krikbuzz Live/);
});
test('shared-state merge retains every ball by sequence',()=>{
  const baseline={users:[],balls:[{seq:1,matchId:'demo'}],predictions:[],chat:[],inningsSummaries:[],nextSeq:2,match:{id:'demo',innings:1}};
  const next={...baseline,balls:[...baseline.balls,{seq:2,matchId:'demo'}],nextSeq:3};
  const merged=app.mergeState(baseline,baseline,next);
  assert.deepEqual(merged.balls.map(ball=>ball.seq),[1,2]);
});
test('signup/login and admin-only simulation enforce roles',async()=>{
  assert.equal(fan.user.role,'fan');assert.equal(admin.user.role,'admin');
  assert.equal((await request('/api/auth/login',{method:'POST',body:{email:'fan@example.test',password:'fan-password-123'}})).status,200);
  assert.equal((await request('/api/matches/demo/simulate',{method:'POST',token:fan.token,body:{runs:0}})).status,403);
  assert.equal((await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{runs:0}})).status,201);
});
test('predictions lock at over start, score, and leaderboard reflects points',async()=>{
  const prediction=await request('/api/matches/demo/predictions',{method:'POST',token:fan.token,body:{innings:1,over:2,bucket:'0-5'}});
  assert.equal(prediction.status,201);
  assert.equal((await request('/api/matches/demo/predictions',{method:'POST',token:fan.token,body:{innings:1,over:2,bucket:'6-10'}})).status,409);
  for(let i=0;i<11;i++){const result=await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{runs:i>=5?0:1,wicket:false}});assert.equal(result.status,201);}
  const leaderboard=await request('/api/matches/demo/leaderboard');assert.equal(leaderboard.data.leaderboard[0].points,10);
});
test('feed replay returns every delivery after the requested sequence',async()=>{
  const feed=await request('/api/matches/demo/balls?since=2');assert.ok(feed.data.balls.length>=5);assert.ok(feed.data.balls.every(ball=>ball.seq>2));
  assert.deepEqual(feed.data.balls.map(ball=>ball.seq),[...feed.data.balls.map(ball=>ball.seq)].sort((a,b)=>a-b));
});
test('bootstrap returns the initial match view in one response',async()=>{
  const snapshot=await request('/api/bootstrap?since=2');
  assert.equal(snapshot.status,200);assert.equal(snapshot.data.match.id,'demo');
  assert.ok(Array.isArray(snapshot.data.balls));assert.ok(snapshot.data.balls.every(ball=>ball.seq>2));
  assert.ok(Array.isArray(snapshot.data.messages));
});
test('wide deliveries do not count as legal balls or skip the next ball number',async()=>{
  const before=(await request('/api/matches')).data[0].legalBalls;
  const wide=await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{wide:true,runs:0,wicket:false}});assert.equal(wide.status,201);
  assert.equal((await request('/api/matches')).data[0].legalBalls,before);
  const legal=await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{runs:0,wicket:false}});assert.equal(legal.data.ball.ball,1);assert.equal(legal.data.ball.over,3);
});
test('chat blocks abuse, broadcasts, and applies the 5-per-10-second limit',async()=>{
  const abuse=await request('/api/matches/demo/chat',{method:'POST',token:fan.token,body:{text:'You are an idiot'}});assert.equal(abuse.status,422);
  for(let i=0;i<5;i++)assert.equal((await request('/api/matches/demo/chat',{method:'POST',token:fan.token,body:{text:`Great over ${i}`}})).status,201);
  assert.equal((await request('/api/matches/demo/chat',{method:'POST',token:fan.token,body:{text:'Sixth message'}})).status,429);
});
test('ask endpoint answers from the stored match context',async()=>{
  const answer=await request('/api/matches/demo/ask',{method:'POST',body:{question:'What is the score?'}});assert.equal(answer.status,200);assert.match(answer.data.answer,/Stored score/);
  const unknown=await request('/api/matches/demo/ask',{method:'POST',body:{question:'What is the weather?'}});assert.match(unknown.data.answer,/cannot be answered/);
});
test('websocket reconnect replays missed balls in ascending sequence order',async()=>{
  const socket=new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=2`),received=[];
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('timed out waiting for replay')),3000);socket.on('message',data=>{const message=JSON.parse(data.toString());if(message.type==='ball')received.push(message.seq);});socket.on('open',()=>setTimeout(()=>{clearTimeout(timer);socket.close();resolve();},50));socket.on('error',reject);});
  assert.deepEqual(received,app.db.balls.filter(ball=>ball.seq>2).map(ball=>ball.seq));
});
test('one simulated ball fans out to 50 clients in under one second',async()=>{
  const since=app.db.nextSeq-1,clients=Array.from({length:50},()=>new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=${since}`));
  try {
    await Promise.all(clients.map(socket=>new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);} )));
    const deliveries=clients.map(socket=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('ball fan-out exceeded one second')),1000);socket.on('message',data=>{const message=JSON.parse(data.toString());if(message.type==='ball'){clearTimeout(timer);resolve(message.seq);}});}));
    const result=await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{runs:2,wicket:false}});assert.equal(result.status,201);
    const sequences=await Promise.all(deliveries);assert.ok(sequences.every(seq=>seq===result.data.ball.seq));
  } finally {for(const socket of clients)socket.close();}
});
test('feed and manual simulation persist deliveries before responding',async()=>{
  const originalWriteFile=fs.promises.writeFile;let writeCompleted=false;
  fs.promises.writeFile=async function(...args){await new Promise(resolve=>setTimeout(resolve,25));const result=await originalWriteFile.apply(this,args);writeCompleted=true;return result;};
  try{
    app.db.balls.at(-1).createdAt=new Date(Date.now()-4000).toISOString();
    const feed=await request(`/api/matches/demo/balls?since=${app.db.nextSeq-1}`);
    assert.equal(feed.status,200);assert.ok(feed.data.balls.length);assert.equal(writeCompleted,true);
    writeCompleted=false;
    const simulated=await request('/api/matches/demo/simulate',{method:'POST',token:admin.token,body:{runs:1,wicket:false}});
    assert.equal(simulated.status,201);assert.equal(writeCompleted,true);
  }finally{fs.promises.writeFile=originalWriteFile;}
});
