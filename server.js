'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Pool } = require('pg');
const { createClient } = require('redis');
const { waitUntil } = process.env.VERCEL ? require('@vercel/functions') : {};

function loadLocalEnv(file) {
  if(!fs.existsSync(file))return;
  for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
    const match=line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/i);if(!match||process.env[match[1]]!==undefined)continue;
    let value=match[2];if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
    process.env[match[1]]=value;
  }
}
loadLocalEnv(path.join(__dirname,'.env'));

const PORT = Number(process.env.PORT || 3001);
const STORE = process.env.DATA_FILE || (process.env.VERCEL ? path.join('/tmp', 'krikbuzz-live.json') : path.join(__dirname, 'data.json'));
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const SECRET = process.env.JWT_SECRET || 'dev-only-change-this-secret';
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
let geminiBlockedUntil=0;
const MIME = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml' };
const initial = () => ({ users:[], balls:[], predictions:[], chat:[], inningsSummaries:[], nextSeq:1, match:{ id:'demo',status:'live',home:'India',away:'Australia',venue:'Wankhede Stadium, Mumbai',format:'T20',innings:1,batting:'India',bowling:'Australia',target:null } });
let db=initial();
try { if (!DATABASE_URL&&fs.existsSync(STORE)) db={...initial(),...JSON.parse(fs.readFileSync(STORE,'utf8'))}; }
catch (error) { console.error(`Could not read ${STORE}:`,error.message); }

const pool=DATABASE_URL?new Pool({connectionString:DATABASE_URL,ssl:process.env.PGSSLMODE==='disable'?false:{rejectUnauthorized:false},max:Number(process.env.PGPOOL_MAX||(process.env.VERCEL?1:5)),connectionTimeoutMillis:8_000,idleTimeoutMillis:Number(process.env.PGPOOL_IDLE_TIMEOUT_MS||(process.env.VERCEL?10_000:30_000)),idle_in_transaction_session_timeout:15_000}):null;
let storeReady=null,storeBaseline=null,storeRefreshPromise=null,storeRefreshedAt=0;
const clone=value=>JSON.parse(JSON.stringify(value));
function mergeById(current,baseline,next) {
  const key=item=>item.id??item.seq;
  const values=new Map(current.map(item=>[key(item),item]));
  const baseById=new Map(baseline.map(item=>[key(item),item])),nextById=new Map(next.map(item=>[key(item),item]));
  for(const [id,oldItem] of baseById){if(!nextById.has(id))values.delete(id);else if(JSON.stringify(nextById.get(id))!==JSON.stringify(oldItem))values.set(id,nextById.get(id));}
  for(const [id,item] of nextById)if(!baseById.has(id))values.set(id,item);
  return [...values.values()];
}
function mergeState(current,baseline,next) {
  const merged={...current};
  for(const field of ['users','balls','predictions','chat','inningsSummaries'])merged[field]=mergeById(current[field]||[],baseline[field]||[],next[field]||[]);
  if(JSON.stringify(next.match)!==JSON.stringify(baseline.match))merged.match=next.match;
  merged.nextSeq=Math.max(current.nextSeq||1,next.nextSeq||1);
  return merged;
}
async function initializeStore() {
  if(!pool)return;
  if(!storeReady)storeReady=(async()=>{
    await pool.query('CREATE TABLE IF NOT EXISTS krikbuzz_app_state (id smallint PRIMARY KEY CHECK (id = 1), payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
    await pool.query('CREATE SEQUENCE IF NOT EXISTS krikbuzz_ball_seq START WITH 1');
    await pool.query('INSERT INTO krikbuzz_app_state (id,payload) VALUES (1,$1::jsonb) ON CONFLICT (id) DO NOTHING',[JSON.stringify(db)]);
    const {rows}=await pool.query('SELECT payload FROM krikbuzz_app_state WHERE id=1');
    Object.assign(db,{...initial(),...rows[0].payload});storeBaseline=clone(db);
    await pool.query("SELECT setval('krikbuzz_ball_seq',$1,$2)",[Math.max(1,db.nextSeq-1),db.nextSeq>1]);
  })().catch(error=>{storeReady=null;throw error;});
  await storeReady;
}
async function refreshStore(cacheMs=0) {
  await initializeStore();
  if(!pool)return;
  if(storeRefreshPromise){await storeRefreshPromise;return;}
  if(cacheMs>0&&Date.now()-storeRefreshedAt<cacheMs)return;
  storeRefreshPromise=pool.query('SELECT payload FROM krikbuzz_app_state WHERE id=1').then(({rows})=>{
    if(rows[0]){Object.assign(db,{...initial(),...rows[0].payload});storeBaseline=clone(db);}
    storeRefreshedAt=Date.now();
  }).finally(()=>{storeRefreshPromise=null;});
  await storeRefreshPromise;
}

let writeQueue=Promise.resolve();
function persist() {
  const snapshot=clone(db),baseline=storeBaseline?clone(storeBaseline):initial();
  writeQueue=writeQueue.catch(()=>{}).then(async()=>{
    if(pool){
      await initializeStore();
      const client=await pool.connect();
      let discardClient;
      try {
        await client.query('BEGIN');await client.query('SELECT id FROM krikbuzz_app_state WHERE id=1 FOR UPDATE');
        const {rows}=await client.query('SELECT payload FROM krikbuzz_app_state WHERE id=1');
        const merged=mergeState(rows[0].payload,baseline,snapshot);
        await client.query('UPDATE krikbuzz_app_state SET payload=$1::jsonb,updated_at=now() WHERE id=1',[JSON.stringify(merged)]);
        await client.query('COMMIT');storeBaseline=clone(merged);storeRefreshedAt=0;
      } catch(error) {
        try { await client.query('ROLLBACK'); }
        catch(rollbackError) { discardClient=rollbackError;console.error('Postgres rollback failed:',rollbackError.message); }
        throw error;
      } finally { client.release(discardClient); }
      return;
    }
    const content=JSON.stringify(snapshot,null,2);
    const temp=`${STORE}.${process.pid}.tmp`;
    await fs.promises.mkdir(path.dirname(path.resolve(STORE)),{recursive:true});
    await fs.promises.writeFile(temp,content);
    await fs.promises.rename(temp,STORE);
  });
  return writeQueue;
}

const clients=new Set();
let commentaryQueue=Promise.resolve();
const INSTANCE_ID=crypto.randomUUID();
let redisPublisher=null,redisSubscriber=null,redisReady=null;
function scheduleBackgroundTask(task) { if(waitUntil)waitUntil(task); }
async function initializeRedis(){
  if(!REDIS_URL)return;
  if(!redisReady)redisReady=(async()=>{
    redisPublisher=createClient({url:REDIS_URL});redisSubscriber=redisPublisher.duplicate();
    redisPublisher.on('error',error=>console.error('Redis publisher:',error.message));redisSubscriber.on('error',error=>console.error('Redis subscriber:',error.message));
    await Promise.all([redisPublisher.connect(),redisSubscriber.connect()]);
    await redisSubscriber.subscribe('krikbuzz:events',raw=>{try{const event=JSON.parse(raw);if(event.origin!==INSTANCE_ID)broadcastLocal(event.payload);}catch(error){console.error('Redis event:',error.message);}});
  })().catch(error=>{redisReady=null;throw error;});
  await redisReady;
}
const json=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','access-control-allow-origin':'*','access-control-allow-headers':'content-type,authorization','access-control-allow-methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(value));};
function body(req) { return new Promise((resolve,reject)=>{let data='';req.on('data',chunk=>{data+=chunk;if(data.length>100_000){reject(Object.assign(new Error('Request too large'),{status:413}));req.destroy();}});req.on('end',()=>{try{resolve(data?JSON.parse(data):{});}catch{reject(Object.assign(new Error('Invalid JSON'),{status:400}));}});req.on('error',reject);}); }
function tokenFor(user) { const payload=Buffer.from(JSON.stringify({sub:user.id,exp:Date.now()+7*864e5})).toString('base64url');return `${payload}.${crypto.createHmac('sha256',SECRET).update(payload).digest('base64url')}`; }
function auth(req,required=true) {
  const token=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  if(!token){if(required)throw Object.assign(new Error('Sign in required'),{status:401});return null;}
  const [payload,sig]=token.split('.');const expected=crypto.createHmac('sha256',SECRET).update(payload||'').digest();let supplied;
  try{supplied=Buffer.from(sig||'','base64url');}catch{supplied=Buffer.alloc(0);}
  if(supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected))throw Object.assign(new Error('Invalid token'),{status:401});
  let claims;try{claims=JSON.parse(Buffer.from(payload,'base64url').toString());}catch{throw Object.assign(new Error('Invalid token'),{status:401});}
  if(claims.exp<Date.now())throw Object.assign(new Error('Session expired'),{status:401});
  const user=db.users.find(item=>item.id===claims.sub);if(!user)throw Object.assign(new Error('User not found'),{status:401});return user;
}
const publicUser=user=>({id:user.id,name:user.name,email:user.email,role:user.role});
function score(innings=db.match.innings) {
  const balls=db.balls.filter(item=>item.innings===innings);
  const runs=balls.reduce((sum,item)=>sum+item.totalRuns,0),wickets=balls.filter(item=>item.wicket).length;
  const legal=balls.filter(item=>!item.extras?.wide&&!item.extras?.noBall).length;
  return {runs,wickets,legalBalls:legal,overs:`${Math.floor(legal/6)}.${legal%6}`,runRate:legal?Number((runs/(legal/6)).toFixed(2)):0};
}
function broadcastLocal(value) { const message=JSON.stringify(value);for(const ws of clients)if(ws.readyState===WebSocket.OPEN&&ws.matchId===value.matchId)ws.send(message); }
function publish(value) { broadcastLocal(value);if(redisPublisher?.isReady)redisPublisher.publish('krikbuzz:events',JSON.stringify({origin:INSTANCE_ID,payload:value})).catch(error=>console.error('Redis publish:',error.message)); }
function fallbackCommentary(ball) {
  if(ball.wicket)return `Wicket! ${ball.bowler} strikes — a big moment for ${db.match.bowling}.`;
  if(ball.totalRuns===4)return `Four! ${ball.batter} finds the boundary.`;
  if(ball.totalRuns===6)return `Six! ${ball.batter} sends it into the stands.`;
  if(ball.totalRuns===0)return `Dot ball. ${ball.bowler} keeps the pressure on.`;
  return `${ball.batter} takes ${ball.totalRuns} ${ball.totalRuns===1?'run':'runs'}; ${ball.bowler} continues the over.`;
}
async function gemini(prompt,{temperature=0.2,maxOutputTokens=120,timeoutMs=10_000}={}) {
  if(!GEMINI_KEY)return null;
  if(Date.now()<geminiBlockedUntil)return null;
  const response=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,{
    method:'POST',headers:{'content-type':'application/json','x-goog-api-key':GEMINI_KEY},signal:AbortSignal.timeout(timeoutMs),
    body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature,maxOutputTokens}})
  });
  if(!response.ok){const detail=await response.json().catch(()=>null);if(response.status===429)geminiBlockedUntil=Date.now()+30_000;const message=String(detail?.error?.message||'').slice(0,180);throw new Error(`Gemini returned HTTP ${response.status}${message?`: ${message}`:''}`);}
  const payload=await response.json();return payload.candidates?.[0]?.content?.parts?.map(part=>part.text||'').join('').trim()||null;
}
function generateAiCommentary(ball) {
  if(!GEMINI_KEY)return;
  const task=(async()=>{
    const data={innings:ball.innings,over:ball.over,ball:ball.ball,batter:ball.batter,bowler:ball.bowler,runs:ball.runs,totalRuns:ball.totalRuns,wicket:ball.wicket,dismissal:ball.dismissal,extras:ball.extras};
    try { const line=await gemini(`Write one lively, concise cricket commentary line using ONLY this delivery data. Never add statistics, players, events or context not present in the data. Return only the line. Data: ${JSON.stringify(data)}`,{maxOutputTokens:70,timeoutMs:12_000});
      if(line){ball.commentary=line.replace(/[\r\n]+/g,' ').slice(0,240);await persist();publish({type:'commentary',matchId:ball.matchId,seq:ball.seq,commentary:ball.commentary});}
    } catch(error) { console.error('AI commentary fallback:',error.message); }
  })();
  scheduleBackgroundTask(task);
  commentaryQueue=Promise.allSettled([commentaryQueue,task]).then(()=>{});
  return task;
}
async function emitBall(input={}) {
  const innings=db.match.innings,previous=[...db.balls].reverse().find(item=>item.innings===innings);let over=previous?.over||1,ball=previous?.ball||0;
  const legal=!input.wide&&!input.noBall;
  if(legal){ball++;if(ball>6){over++;ball=1;}}
  const runs=Number.isInteger(input.runs)?Math.max(0,Math.min(6,input.runs)):[0,1,0,1,2,0,4,1,0,6,1,0,2,0,1,4,0,1][db.nextSeq%18];
  const wicket=typeof input.wicket==='boolean'?input.wicket:db.nextSeq%31===0;
  const delivery={seq:db.nextSeq++,matchId:'demo',innings,over,ball,batter:String(input.batter||(db.match.batting==='India'?'S. Gill':'M. Marsh')).slice(0,80),bowler:String(input.bowler||(db.match.bowling==='Australia'?'P. Cummins':'J. Bumrah')).slice(0,80),runs:wicket?0:runs,extras:{wide:!!input.wide,noBall:!!input.noBall},totalRuns:(wicket?0:runs)+(input.wide?1:0),wicket,dismissal:wicket?'caught':'',commentary:'',createdAt:new Date().toISOString()};
  delivery.commentary=fallbackCommentary(delivery);db.balls.push(delivery);scorePredictions(delivery.innings,delivery.over);
  publish({type:'ball',...delivery,score:score(delivery.innings)});generateAiCommentary(delivery);
  const save=persist(),advance=advanceInningsIfNeeded();await Promise.all([save,advance]);return delivery;
}
function scorePredictions(innings,over) {
  const completed=db.balls.filter(item=>item.innings===innings&&item.over===over);
  if(completed.filter(item=>!item.extras?.wide&&!item.extras?.noBall).length<6)return;
  const total=completed.reduce((sum,item)=>sum+item.totalRuns,0),actual=total<=5?'0-5':total<=10?'6-10':'11+',order=['0-5','6-10','11+'];
  for(const prediction of db.predictions.filter(item=>item.innings===innings&&item.over===over&&item.points==null)){
    const distance=Math.abs(order.indexOf(prediction.bucket)-order.indexOf(actual));prediction.points=distance===0?10:distance===1?3:0;
    publish({type:'prediction-scored',matchId:'demo',predictionId:prediction.id,points:prediction.points,actual});
  }
}
function inningsHighlights(innings){
  const balls=db.balls.filter(item=>item.innings===innings),batterRuns=new Map(),bowlerWickets=new Map();
  for(const ball of balls){batterRuns.set(ball.batter,(batterRuns.get(ball.batter)||0)+(ball.wicket?0:ball.runs));if(ball.wicket)bowlerWickets.set(ball.bowler,(bowlerWickets.get(ball.bowler)||0)+1);}
  const top=[...batterRuns].sort((a,b)=>b[1]-a[1])[0],bowler=[...bowlerWickets].sort((a,b)=>b[1]-a[1])[0],s=score(innings);
  return [`${db.match.batting} finished on ${s.runs}/${s.wickets} in ${s.overs} overs.`,top?`${top[0]} top-scored with ${top[1]} runs.`:'No batter scored in the stored innings.',bowler?`${bowler[0]} took ${bowler[1]} wicket${bowler[1]===1?'':'s'}.`:'No wickets fell in the stored innings.'];
}
function summarizeInnings(innings){
  if(db.inningsSummaries.some(item=>item.innings===innings))return Promise.resolve();
  const summary={id:crypto.randomUUID(),matchId:'demo',innings,highlights:inningsHighlights(innings),createdAt:new Date().toISOString()};
  db.inningsSummaries.push(summary);const save=persist();publish({type:'innings-summary',matchId:'demo',summary});
  if(GEMINI_KEY){const data={innings,score:score(innings),balls:db.balls.filter(item=>item.innings===innings).map(({over,ball,batter,bowler,runs,totalRuns,wicket})=>({over,ball,batter,bowler,runs,totalRuns,wicket}))};const task=gemini(`Return JSON array of exactly 3 concise factual highlights for this completed innings. Use only supplied data, no invented details or statistics. Data: ${JSON.stringify(data)}`,{maxOutputTokens:120}).then(async raw=>{const highlights=JSON.parse((raw||'').replace(/^```(?:json)?\s*|\s*```$/g,''));if(Array.isArray(highlights)&&highlights.length===3&&highlights.every(x=>typeof x==='string'&&x.length<180)){summary.highlights=highlights;await persist();publish({type:'innings-summary',matchId:'demo',summary});}}).catch(error=>console.error('AI innings summary fallback:',error.message));scheduleBackgroundTask(task);}
  return save;
}
function advanceInningsIfNeeded(){
  const s=score(db.match.innings);if(s.legalBalls<120&&s.wickets<10)return Promise.resolve();
  const ended=db.match.innings,summarySave=summarizeInnings(ended);
  db.match.innings=ended>=2?1:ended+1;db.match.batting=ended>=2?'India':db.match.away;db.match.bowling=ended>=2?'Australia':db.match.home;db.match.target=ended===1?s.runs+1:null;
  if(ended>=2)db.match.status='live';return Promise.all([summarySave,persist()]);
}
function matchFacts(question) {
  const innings=db.match.innings,balls=db.balls.filter(item=>item.innings===innings),current=score(innings),totals={};
  for(const ball of balls){totals[ball.batter]??=0;if(!ball.wicket)totals[ball.batter]+=ball.runs;}
  const ordered=Object.entries(totals).sort((a,b)=>b[1]-a[1]);
  return {question,match:{batting:db.match.batting,bowling:db.match.bowling,innings,...current},batters:ordered.map(([name,runs])=>({name,runs})),lastBalls:balls.slice(-12).map(({over,ball,batter,bowler,runs,totalRuns,wicket,extras,commentary})=>({over,ball,batter,bowler,runs,totalRuns,wicket,extras,commentary}))};
}
function deterministicAnswer(question,facts) {
  const text=question.toLowerCase(),top=facts.batters[0];
  if(/top scor|most run|highest run|leading batter/.test(text))return top?`${top.name} is the top scorer in the stored feed with ${top.runs} runs.`:'The stored feed does not have enough batting data to identify a top scorer.';
  if(/last ball|last delivery/.test(text)){const last=facts.lastBalls.at(-1);return last?`Ball ${last.over}.${last.ball}: ${last.commentary}`:'No delivery is stored yet.';}
  if(/score|runs|wicket|over|run rate|rate/.test(text)){const s=facts.match;return `Stored score: ${s.batting} ${s.runs}/${s.wickets} after ${s.overs} overs (run rate ${s.runRate}).`;}
  return 'I can answer from stored match data about the current score, run rate, top scorer, or recent deliveries. This question cannot be answered from the available feed.';
}
function groundedAiAnswer(answer,facts) {
  if(!answer||answer.length>700)return false;
  const numeric=[...answer.matchAll(/\b\d+(?:\.\d+)?\b/g)].map(match=>match[0]);
  const allowed=new Set([facts.match.runs,facts.match.wickets,facts.match.legalBalls,facts.match.overs,facts.match.runRate,...facts.batters.map(item=>item.runs),...facts.lastBalls.flatMap(item=>[item.over,item.ball,item.runs,item.totalRuns])].map(String));
  if(numeric.some(value=>!allowed.has(value)))return false;
  const knownNames=[facts.match.batting,facts.match.bowling,...facts.batters.map(item=>item.name),...facts.lastBalls.flatMap(item=>[item.batter,item.bowler])].map(name=>name.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,' ').split(/\s+/).filter(Boolean));
  const properNames=[...answer.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g)].map(match=>match[0]);
  return properNames.every(name=>knownNames.some(words=>words.includes(name.toLowerCase()))||['The','Stored','Ball','I','This'].includes(name));
}
async function answerQuestion(question) {
  const facts=matchFacts(question),fallback=deterministicAnswer(question,facts);if(!GEMINI_KEY)return fallback;
  try { const raw=await gemini(`You are Krikbuzz match Q&A. Answer only using the JSON facts below. If the facts do not directly answer the question, say that the stored feed cannot answer. Do not calculate or invent any number. Return only JSON with shape {"answer":"..."}. Facts: ${JSON.stringify(facts)}`,{maxOutputTokens:180});
    const parsed=JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g,''));return groundedAiAnswer(parsed.answer,facts)?parsed.answer:fallback;
  } catch(error) { console.error('AI Q&A fallback:',error.message);return fallback; }
}
async function moderateMessage(message) {
  if(!GEMINI_KEY)return /(?:\b(?:fuck|shit|bitch|cunt|bastard|asshole|idiot|moron)\b|\b(?:kill|rape)\s+(?:yourself|them)\b)/i.test(message);
  try { const raw=await gemini(`Classify the fan chat message for targeted harassment, threats, slurs, or explicit abuse. Return exactly ALLOW or BLOCK. Do not block ordinary cricket criticism. Message: ${JSON.stringify(message)}`,{maxOutputTokens:8});return /^BLOCK\b/i.test(raw||''); }
  catch(error) { console.error('AI moderation fallback:',error.message);return /(?:\b(?:fuck|shit|bitch|cunt|bastard|asshole|idiot|moron)\b|\b(?:kill|rape)\s+(?:yourself|them)\b)/i.test(message); }
}

async function getBalls(since) {
  const latest=db.balls.at(-1);
  if(!latest||Date.now()-Date.parse(latest.createdAt)>=3000){
    let shouldEmit=true;
    if(redisPublisher?.isReady)shouldEmit=!!(await redisPublisher.set('krikbuzz:demo-simulator-leader',INSTANCE_ID,{NX:true,PX:2800}));
    if(shouldEmit)await emitBall();
  }
  return db.balls.filter(ball=>ball.seq>since);
}

async function api(req,res,url) {
  const route=url.pathname;if(req.method==='OPTIONS')return json(res,204,{});
  await refreshStore(req.method==='GET'&&route!=='/api/health'?500:0);await initializeRedis();
  if(route==='/api/health'&&req.method==='GET')return json(res,200,{status:'ok'});
  if(route==='/api/bootstrap'&&req.method==='GET'){
    const parsed=Number(url.searchParams.get('since')||0),since=Number.isFinite(parsed)?Math.max(0,parsed):0;
    const balls=await getBalls(since);
    return json(res,200,{match:{...db.match,...score(),inningsSummaries:db.inningsSummaries},balls,messages:db.chat.filter(item=>item.matchId==='demo').slice(-100)});
  }
  if(route==='/api/auth/signup'&&req.method==='POST'){
    const input=await body(req),email=String(input.email||'').trim().toLowerCase(),name=String(input.name||'').trim(),password=String(input.password||'');
    if(!/^\S+@\S+\.\S+$/.test(email)||!name||name.length>60)return json(res,400,{error:'A valid email and name (1–60 characters) are required'});
    if(password.length<8||password.length>200)return json(res,400,{error:'Password must be 8–200 characters'});
    if(db.users.some(user=>user.email===email))return json(res,409,{error:'Email already registered'});
    const salt=crypto.randomBytes(16).toString('hex'),hash=crypto.scryptSync(password,salt,64).toString('hex');
    const user={id:crypto.randomUUID(),name,email,salt,password:hash,role:process.env.ADMIN_EMAIL?.toLowerCase()===email?'admin':'fan',createdAt:new Date().toISOString()};
    db.users.push(user);await persist();return json(res,201,{token:tokenFor(user),user:publicUser(user)});
  }
  if(route==='/api/auth/login'&&req.method==='POST'){
    const input=await body(req),user=db.users.find(item=>item.email===String(input.email||'').trim().toLowerCase());
    if(!user||crypto.scryptSync(String(input.password||''),user.salt,64).toString('hex')!==user.password)return json(res,401,{error:'Email or password is incorrect'});
    return json(res,200,{token:tokenFor(user),user:publicUser(user)});
  }
  if(route==='/api/matches'&&req.method==='GET')return json(res,200,[{...db.match,...score(),inningsSummaries:db.inningsSummaries}]);
  const matchRoute=route.match(/^\/api\/matches\/([^/]+)(?:\/(.*))?$/);
  if(!matchRoute)return json(res,404,{error:'Not found'});
  const [ ,id,action='']=matchRoute;if(id!=='demo')return json(res,404,{error:'Match not found'});
  if(action==='balls'&&req.method==='GET'){
    const parsed=Number(url.searchParams.get('since')||0),since=Number.isFinite(parsed)?Math.max(0,parsed):0;
    return json(res,200,{balls:await getBalls(since)});
  }
  if(action==='chat'&&req.method==='GET')return json(res,200,{messages:db.chat.filter(item=>item.matchId===id).slice(-100)});
  if(action==='predictions'&&req.method==='POST'){
    const user=auth(req),input=await body(req);
    if(!Number.isInteger(input.innings)||input.innings<1||!Number.isInteger(input.over)||input.over<1||!['0-5','6-10','11+'].includes(input.bucket))return json(res,400,{error:'innings, over and a valid bucket are required'});
    const inningsBalls=db.balls.filter(ball=>ball.innings===input.innings),currentOver=inningsBalls.reduce((max,ball)=>Math.max(max,ball.over),0);
    if(input.over<=currentOver)return json(res,409,{error:'This over has already started; predictions are locked'});
    if(db.predictions.some(item=>item.userId===user.id&&item.innings===input.innings&&item.over===input.over))return json(res,409,{error:'You have already predicted for this over'});
    const prediction={id:crypto.randomUUID(),userId:user.id,name:user.name,innings:input.innings,over:input.over,bucket:input.bucket,points:null,createdAt:new Date().toISOString()};
    db.predictions.push(prediction);await persist();return json(res,201,{prediction});
  }
  if(action==='leaderboard'&&req.method==='GET'){
    const scores=new Map();for(const prediction of db.predictions)if(prediction.points!=null){const row=scores.get(prediction.userId)||{userId:prediction.userId,name:prediction.name,points:0,predictions:0};row.points+=prediction.points;row.predictions++;scores.set(prediction.userId,row);}
    return json(res,200,{leaderboard:[...scores.values()].sort((a,b)=>b.points-a.points).slice(0,50)});
  }
  if(action==='chat'&&req.method==='POST'){
    const user=auth(req),input=await body(req),message=String(input.text||'').trim(),now=Date.now();
    if(!message||message.length>500)return json(res,400,{error:'Message must be 1–500 characters'});
    if(redisPublisher?.isReady){const key=`krikbuzz:chat-rate:${id}:${user.id}`,count=await redisPublisher.incr(key);if(count===1)await redisPublisher.pExpire(key,10_000);if(count>5)return json(res,429,{error:'Slow down — max 5 messages per 10 seconds'});}
    else if(db.chat.filter(item=>item.userId===user.id&&now-Date.parse(item.createdAt)<10_000).length>=5)return json(res,429,{error:'Slow down — max 5 messages per 10 seconds'});
    if(await moderateMessage(message))return json(res,422,{error:'Message blocked by community moderation'});
    const item={id:crypto.randomUUID(),matchId:id,userId:user.id,name:user.name,text:message,createdAt:new Date().toISOString()};
    db.chat.push(item);await persist();publish({type:'chat',matchId:id,message:item});return json(res,201,{message:item});
  }
  if(action==='ask'&&req.method==='POST'){
    const input=await body(req),question=String(input.question||'').trim();if(!question||question.length>500)return json(res,400,{error:'question is required (max 500 characters)'});
    return json(res,200,{answer:await answerQuestion(question)});
  }
  if(action==='simulate'&&req.method==='POST'){
    const user=auth(req);if(user.role!=='admin')return json(res,403,{error:'Admin role required'});
    const input=await body(req);return json(res,201,{ball:await emitBall(input)});
  }
  return json(res,404,{error:'Not found'});
}

const server=http.createServer((req,res)=>{
  const url=new URL(req.url,`http://${req.headers.host||'localhost'}`);
  if(url.pathname.startsWith('/api/')){api(req,res,url).catch(error=>{console.error(error);if(!res.headersSent)json(res,error.status||500,{error:error.status?error.message:'Internal server error'});});return;}
  let relative;try{relative=url.pathname==='/'?'index.html':decodeURIComponent(url.pathname).replace(/^\/+/, '');}catch{return json(res,400,{error:'Invalid path'});}
  const root=path.resolve(__dirname,'public'),file=path.resolve(root,relative);
  if(!file.startsWith(root+path.sep)){res.writeHead(403);return res.end();}
  fs.readFile(file,(error,data)=>{if(error){res.writeHead(error.code==='ENOENT'?404:500);return res.end('Not found');}res.writeHead(200,{'content-type':MIME[path.extname(file)]||'application/octet-stream','cache-control':'no-cache'});res.end(data);});
});
const wss=new WebSocketServer({noServer:true});
server.on('upgrade',(req,socket,head)=>{let url;try{url=new URL(req.url,`http://${req.headers.host}`);}catch{return socket.destroy();}if(url.pathname!=='/ws'&&url.pathname!=='/api/ws')return socket.destroy();wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req,url));});
wss.on('connection',async(ws,req,url)=>{
  try{await refreshStore();await initializeRedis();}catch(error){console.error('WebSocket store/realtime:',error.message);ws.close(1011,'Store unavailable');return;}
  ws.matchId=url.searchParams.get('matchId')||'demo';
  if(ws.matchId!=='demo'){ws.close(1008,'Unknown match');return;}
  const parsed=Number(url.searchParams.get('since')||0),since=Number.isFinite(parsed)?Math.max(0,parsed):0;
  for(const ball of db.balls.filter(item=>item.seq>since))ws.send(JSON.stringify({type:'ball',...ball,score:score(ball.innings)}));
  clients.add(ws);ws.on('close',()=>clients.delete(ws));
  if(!simulatorTimer){simulatorTimer=setInterval(async()=>{if(!clients.size)return;try{if(redisPublisher?.isReady){const leader=await redisPublisher.set('krikbuzz:demo-simulator-leader',INSTANCE_ID,{NX:true,PX:2800});if(!leader)return;}await emitBall();}catch(error){console.error('Live simulator:',error.message);}},3000);simulatorTimer.unref();}
});
let simulatorTimer=null;

function start({simulate=true}={}) {
  if(GEMINI_KEY)console.log(`Gemini AI enabled with model ${GEMINI_MODEL}`);
  if(simulate){if(!db.balls.length)emitBall().catch(error=>console.error('Live simulator:',error.message));if(!simulatorTimer)simulatorTimer=setInterval(()=>emitBall().catch(error=>console.error('Live simulator:',error.message)),3000);simulatorTimer.unref();}
  server.listen(PORT,()=>console.log(`Krikbuzz Live listening on http://localhost:${PORT}`));return server;
}
if(require.main===module)start();
module.exports={server,db,api,score,emitBall,scorePredictions,answerQuestion,moderateMessage,start,persist,mergeState};
